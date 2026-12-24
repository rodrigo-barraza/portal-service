// ─── Container Rollback ─────────────────────────────────────
// Swaps an image's `:latest` and `:previous` (see ImageTags) and replaces
// the container, since Docker binds a container to an image at creation.
//
// The replacement is created under a name of its own while the original
// still runs. The original is only removed once the replacement has proved
// itself (see ReplacementWatch); until then every failure puts it back, by
// id. All the while every name and id involved is under the action's lock.

import { randomBytes } from "node:crypto";
import { HttpError } from "@rodrigo-barraza/utilities-library/service";
import { getErrorMessage } from "@rodrigo-barraza/utilities-library";
import type { DeviceEntry } from "../../types.ts";
import { DockerClient } from "../../wrappers/DockerClient.ts";
import { describeDockerError } from "../../wrappers/DockerErrors.ts";
import logger from "../../utils/logger.ts";
import type { Hold } from "./ContainerGuard.ts";
import type { ContainerInspect } from "./ContainerLifecycle.ts";
import {
  ensureRunning,
  inspectContainer,
  isKnownToRest,
  lookAt,
  type Sighting,
} from "./ContainerRunning.ts";
import { expectStatus, post } from "./DockerCommands.ts";
import {
  inspectImage,
  restoreTags,
  swapTags,
  type TagSwap,
} from "./ImageTags.ts";
import {
  planReplacement,
  type OriginalContainer,
  type Replacement,
} from "./ReplacementConfig.ts";
import {
  DEFAULT_TIMING,
  watchReplacement,
  type RollbackTiming,
} from "./ReplacementWatch.ts";
import type { ContainerIdentity } from "./SelfContainer.ts";

/** Creating and stopping can take minutes on a machine short of memory. */
const SLOW_STEP_TIMEOUT_MS = 120_000;

interface RollbackPlan extends TagSwap {
  container: ContainerIdentity;
  /** It ran before, so it has to run after, whatever happens. */
  wasRunning: boolean;
  replacement: Replacement;
  /** Names nobody else uses, for the two containers in between. */
  newName: string;
  oldName: string;
  timing: RollbackTiming;
}

// ── Steps ───────────────────────────────────────────────────

/** Read everything the rollback needs. Nothing is changed yet. */
async function planRollback(
  device: DeviceEntry,
  imageName: string,
  container: ContainerIdentity,
  timing: RollbackTiming,
): Promise<RollbackPlan> {
  const previous = await inspectImage(device, `${imageName}:previous`);
  if (!previous) {
    throw new HttpError("No previous image available for rollback", 400);
  }
  const original = (await inspectContainer(device, container.id).catch(
    (error: unknown) => {
      throw new HttpError(
        `The container could not be inspected: ${describeDockerError(error)}`,
        502,
      );
    },
  )) as ContainerInspect & OriginalContainer & { Image: string };

  if (original.Image === previous.Id) {
    throw new HttpError(
      `${container.name} already runs the previous image.`,
      400,
    );
  }
  if (original.HostConfig?.AutoRemove) {
    throw new HttpError(
      `${container.name} is removed by Docker as soon as it stops, so it could not be put back.`,
      400,
    );
  }
  const runningImage = await inspectImage(device, original.Image);
  if (!runningImage) {
    throw new HttpError(
      `The image ${container.name} was made from is gone, so its own settings cannot be told from the image's.`,
      502,
    );
  }
  const latest = await inspectImage(device, `${imageName}:latest`);

  const suffix = randomBytes(4).toString("hex");
  return {
    device,
    imageName,
    container,
    wasRunning: Boolean(original.State?.Running || original.State?.Restarting),
    runningImageId: original.Image,
    previousImageId: previous.Id,
    latestImageId: latest?.Id ?? null,
    replacement: planReplacement(original, runningImage.Config ?? {}, {
      tag: `${imageName}:latest`,
      id: previous.Id,
    }),
    newName: `${container.name}-rollback-new-${suffix}`,
    oldName: `${container.name}-rollback-old-${suffix}`,
    timing,
  };
}

/** Remove a container by the id Docker gave it, never by a name. */
async function removeContainer(
  { device, timing }: RollbackPlan,
  containerId: string,
): Promise<boolean> {
  try {
    const response = await DockerClient.dockerRequest(
      device,
      "DELETE",
      `/containers/${containerId}?force=true`,
    );
    expectStatus(response, [204, 404], "The container could not be removed");
    return true;
  } catch (error: unknown) {
    logger.error(
      `[Rollback] ${containerId.slice(0, 12)}: ${getErrorMessage(error)}`,
    );
    // Only the answer may have been lost.
    return (await lookAt(device, containerId, timing.pollMs)) === "gone";
  }
}

/**
 * What a person can find a container by: its name when it was just seen to
 * have it, else its id. A name it only should have may be another one's.
 */
function handleOf(containerId: string, seen: Sighting): string {
  const name = typeof seen === "object" ? seen.Name?.replace(/^\//, "") : null;
  return name || containerId.slice(0, 12);
}

async function currentHandle(
  { device, timing }: RollbackPlan,
  containerId: string,
): Promise<string> {
  return handleOf(
    containerId,
    await lookAt(device, containerId, timing.pollMs),
  );
}

/** What to say of a container that Docker would not remove. */
function leftBehind(name: string): string {
  return ` The failed replacement could not be removed: delete ${name}, or Docker may start it again.`;
}

/**
 * After a create that failed: its answer may have been lost once the
 * container was made. The name holds this rollback's own random part, so
 * what answers to it is ours. Resolves with what is left of it to say.
 */
async function removeOrphan(plan: RollbackPlan): Promise<string> {
  const { device, newName, timing } = plan;
  const orphan = await lookAt(device, newName, timing.pollMs);
  if (orphan === "unknown") {
    return ` A container called ${newName} may have been left behind.`;
  }
  if (orphan === "gone" || orphan.Name !== `/${newName}`) return "";
  return (await removeContainer(plan, orphan.Id)) ? "" : leftBehind(newName);
}

/** Create the replacement beside the original, stopped, and return its id. */
async function createReplacement(
  plan: RollbackPlan,
  hold: Hold,
): Promise<string> {
  const { device, newName, replacement } = plan;
  let replacementId: string;
  try {
    const { body } = await post(
      device,
      `/containers/create?name=${encodeURIComponent(newName)}`,
      [201],
      "The replacement could not be created",
      { body: replacement.payload, timeout: SLOW_STEP_TIMEOUT_MS },
    );
    replacementId = String((JSON.parse(body) as { Id?: unknown }).Id || "");
    if (!replacementId) throw new HttpError("Docker gave it no id.", 502);
  } catch (error: unknown) {
    const left = await removeOrphan(plan);
    throw new HttpError(`${getErrorMessage(error)}${left}`, 502);
  }
  hold(replacementId);

  try {
    const { Image: madeFrom } = await inspectContainer(device, replacementId);
    if (madeFrom !== plan.previousImageId) {
      throw new HttpError(
        `A deploy moved ${plan.imageName}:latest during the rollback.`,
        502,
      );
    }
    for (const [network, endpoint] of replacement.furtherNetworks) {
      await post(
        device,
        `/networks/${encodeURIComponent(network)}/connect`,
        [200],
        `The replacement could not join the network ${network}`,
        { body: { Container: replacementId, EndpointConfig: endpoint } },
      );
    }
  } catch (error: unknown) {
    const left = (await removeContainer(plan, replacementId))
      ? ""
      : leftBehind(await currentHandle(plan, replacementId));
    throw new HttpError(`${getErrorMessage(error)}${left}`, 502);
  }
  return replacementId;
}

async function rename(
  device: DeviceEntry,
  containerId: string,
  name: string,
): Promise<void> {
  await post(
    device,
    `/containers/${containerId}/rename?name=${encodeURIComponent(name)}`,
    [204],
    `A container could not take the name ${name}`,
  );
}

async function stop(device: DeviceEntry, containerId: string): Promise<void> {
  await post(
    device,
    `/containers/${containerId}/stop?t=10`,
    [204, 304],
    "The running container could not be stopped",
    { timeout: SLOW_STEP_TIMEOUT_MS },
  );
}

/** Put the replacement in the original's place, and see that it stays up. */
async function switchOver(
  plan: RollbackPlan,
  replacementId: string,
): Promise<void> {
  const { device, container, timing } = plan;
  if (plan.wasRunning) await stop(device, container.id);
  await rename(device, container.id, plan.oldName);
  await rename(device, replacementId, container.name);
  if (!plan.wasRunning) return;

  await post(
    device,
    `/containers/${replacementId}/start`,
    [204, 304],
    "The previous version could not be started",
    { timeout: SLOW_STEP_TIMEOUT_MS },
  );
  await watchReplacement(device, replacementId, timing);
}

// ── The way back ────────────────────────────────────────────

/** One step on the way back: a failure is logged, and the next step follows. */
async function attempt(step: Promise<void>): Promise<boolean> {
  try {
    await step;
    return true;
  } catch (error: unknown) {
    logger.error(`[Rollback] ${getErrorMessage(error)}`);
    return false;
  }
}

/** Give a container a name, unless it has it; false when that is not certain. */
async function giveName(
  { device, timing }: RollbackPlan,
  containerId: string,
  name: string,
): Promise<boolean> {
  const seen = await lookAt(device, containerId, timing.pollMs);
  if (typeof seen === "object" && seen.Name === `/${name}`) return true;
  return attempt(rename(device, containerId, name));
}

/**
 * Clear the failed replacement out of the original's way: removed, or
 * where Docker refuses that, stopped and under its own name. Resolves with
 * what is seen of it then.
 */
async function clearReplacement(
  plan: RollbackPlan,
  replacementId: string,
): Promise<{ name: string; seen: Sighting }> {
  const { device, newName, timing } = plan;
  if (await removeContainer(plan, replacementId)) {
    return { name: newName, seen: "gone" };
  }
  await attempt(stop(device, replacementId));
  const isNamed = await giveName(plan, replacementId, newName);
  if (await removeContainer(plan, replacementId)) {
    return { name: newName, seen: "gone" };
  }
  const seen = await lookAt(device, replacementId, timing.pollMs);
  const name =
    seen === "unknown" && isNamed ? newName : handleOf(replacementId, seen);
  return { name, seen };
}

/**
 * Undo a switch that failed at any step. Resolves with a sentence on what
 * stands now, since that is what the person who asked has to know. Two of
 * one service would fight over its port and its files, so the original is
 * only started once nothing else can be running in its place.
 */
async function putBack(
  plan: RollbackPlan,
  replacementId: string,
): Promise<string> {
  const { device, container, timing } = plan;
  const left = await clearReplacement(plan, replacementId);
  const remains = left.seen === "gone" ? "" : leftBehind(left.name);
  const holder = (await giveName(plan, container.id, container.name))
    ? { Id: container.id }
    : await lookAt(device, container.name, timing.pollMs);
  const holderId = typeof holder === "object" ? holder.Id : null;
  const name =
    holderId === container.id
      ? container.name
      : await currentHandle(plan, container.id);
  if (holderId && ![container.id, replacementId].includes(holderId)) {
    return `Another container has taken the name ${container.name} meanwhile, so the original was left stopped as ${name}.${remains}`;
  }

  if (plan.wasRunning && !isKnownToRest(left.seen)) {
    const reason =
      left.seen === "unknown"
        ? "Docker does not tell whether the failed replacement still runs"
        : "The failed replacement still runs and could not be stopped";
    return `${reason}, so the original was not started again. Remove ${left.name}, then start ${name}.`;
  }
  if (plan.wasRunning && holder === "unknown") {
    return `Docker does not tell what is called ${container.name} now, so the original was not started again. Find that out, then start ${name}.${remains}`;
  }

  const notes = [
    name === container.name
      ? ""
      : ` It did not get its name back: look for ${name}.`,
    remains,
  ].join("");
  if (!plan.wasRunning) {
    return `The original is back, stopped as it was.${notes}`;
  }
  return (await ensureRunning(device, container.id, 2 * timing.pollMs))
    ? `The original is back and running.${notes}`
    : `The original has NOT been seen running since. Look at ${name}, and start it by hand.${notes}`;
}

/**
 * Roll a container back to `<image>:previous`. Resolves with the message
 * for the person who asked. On failure the tags and the original container
 * are put back, and the error says how that went.
 */
export async function rollbackToPreviousImage(
  device: DeviceEntry,
  imageName: string,
  container: ContainerIdentity,
  { hold, timing = DEFAULT_TIMING }: { hold: Hold; timing?: RollbackTiming },
): Promise<string> {
  const plan = await planRollback(device, imageName, container, timing);
  hold(plan.newName);
  hold(plan.oldName);

  let replacementId: string | null = null;
  try {
    await swapTags(plan);
    logger.info(`[Rollback] ${container.name} → ${plan.previousImageId}`);
    replacementId = await createReplacement(plan, hold);
    await switchOver(plan, replacementId);
  } catch (error: unknown) {
    const tags = await restoreTags(plan);
    const outcome = replacementId
      ? await putBack(plan, replacementId)
      : "The container was not touched.";
    throw new HttpError(`${getErrorMessage(error)} ${outcome}${tags}`, 502);
  }

  const removed = await removeContainer(plan, container.id);
  const done = plan.wasRunning
    ? "Rolled back to previous image and recreated container"
    : "Rolled back to previous image; the container stays stopped, as it was";
  if (removed) return done;
  const left = await currentHandle(plan, container.id);
  return `${done}. The replaced container could not be removed: delete ${left}, or Docker may start it again.`;
}

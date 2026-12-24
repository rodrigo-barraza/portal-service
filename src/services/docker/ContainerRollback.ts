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
import {
  DockerStatusError,
  describeDockerError,
} from "../../wrappers/DockerErrors.ts";
import logger from "../../utils/logger.ts";
import type { Hold } from "./ContainerGuard.ts";
import type { ContainerInspect } from "./ContainerLifecycle.ts";
import { ensureRunning, inspectContainer } from "./ContainerRunning.ts";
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
}

// ── Steps ───────────────────────────────────────────────────

/** Read everything the rollback needs. Nothing is changed yet. */
async function planRollback(
  device: DeviceEntry,
  imageName: string,
  container: ContainerIdentity,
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
  };
}

/** Remove a container by the id Docker gave it, never by a name. */
async function removeContainer(
  device: DeviceEntry,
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
      `[Rollback] ${containerId.slice(0, 12)} was not removed: ${getErrorMessage(error)}`,
    );
    return false;
  }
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
async function removeOrphan({
  device,
  newName,
}: RollbackPlan): Promise<string> {
  try {
    const orphan = await inspectContainer(device, newName);
    if (orphan.Name !== `/${newName}`) return "";
    return (await removeContainer(device, orphan.Id))
      ? ""
      : leftBehind(newName);
  } catch (error: unknown) {
    const isGone = error instanceof DockerStatusError;
    return isGone && error.statusCode === 404
      ? ""
      : ` A container called ${newName} may have been left behind.`;
  }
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
    const isRemoved = await removeContainer(device, replacementId);
    const left = isRemoved ? "" : leftBehind(newName);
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
  timing: RollbackTiming,
): Promise<void> {
  const { device, container } = plan;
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

/** A container as it is now; null when it is gone or cannot be read. */
function lookUp(
  device: DeviceEntry,
  reference: string,
): Promise<ContainerInspect | null> {
  return inspectContainer(device, reference).catch(() => null);
}

/** One step on the way back: a failure is logged, and the next step follows. */
async function attempt(step: Promise<void>): Promise<void> {
  await step.catch((error: unknown) => {
    logger.error(`[Rollback] ${getErrorMessage(error)}`);
  });
}

/** Give a container a name, unless it has it: an answer may have been lost. */
async function giveName(
  device: DeviceEntry,
  containerId: string,
  name: string,
): Promise<void> {
  if ((await lookUp(device, containerId))?.Name === `/${name}`) return;
  await attempt(rename(device, containerId, name));
}

/**
 * Clear the failed replacement out of the original's way: removed, or
 * where Docker refuses that, stopped and under its own name. Null once it
 * is gone, else what is known of it.
 */
async function clearReplacement(
  { device, newName }: RollbackPlan,
  replacementId: string,
): Promise<{ name: string; runs: boolean } | null> {
  if (await removeContainer(device, replacementId)) return null;
  await attempt(stop(device, replacementId));
  await giveName(device, replacementId, newName);
  if (await removeContainer(device, replacementId)) return null;
  const left = await lookUp(device, replacementId);
  return {
    name: left?.Name?.replace(/^\//, "") ?? newName,
    runs: left?.State?.Running === true,
  };
}

/**
 * Undo a switch that failed at any step. Resolves with a sentence on what
 * stands now, since that is what the person who asked has to know.
 */
async function putBack(
  plan: RollbackPlan,
  replacementId: string,
  timing: RollbackTiming,
): Promise<string> {
  const { device, container, wasRunning } = plan;
  const leftover = await clearReplacement(plan, replacementId);
  await giveName(device, container.id, container.name);

  const holder = await lookUp(device, container.name);
  const isForeign =
    holder && holder.Id !== container.id && holder.Id !== replacementId;
  if (isForeign) {
    return `Another container has taken the name ${container.name} meanwhile, so the original was left stopped as ${plan.oldName}.`;
  }
  const name = holder?.Id === container.id ? container.name : plan.oldName;
  if (leftover?.runs && wasRunning) {
    // Two of one service would fight over its port and its files.
    return `The failed replacement still runs and could not be stopped, so the original was left stopped as ${name}. Remove ${leftover.name}, then start ${name}.`;
  }

  const notes = [
    name === container.name ? "" : ` It is now called ${name}.`,
    leftover ? leftBehind(leftover.name) : "",
  ].join("");
  if (!wasRunning) return `The original is back, stopped as it was.${notes}`;
  return (await ensureRunning(device, container.id, 2 * timing.pollMs))
    ? `The original is back and running.${notes}`
    : `The original could NOT be started again. Start ${name} by hand.${notes}`;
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
  const plan = await planRollback(device, imageName, container);
  hold(plan.newName);
  hold(plan.oldName);

  let replacementId: string | null = null;
  try {
    await swapTags(plan);
    logger.info(`[Rollback] ${container.name} → ${plan.previousImageId}`);
    replacementId = await createReplacement(plan, hold);
    await switchOver(plan, replacementId, timing);
  } catch (error: unknown) {
    const tags = await restoreTags(plan);
    const outcome = replacementId
      ? await putBack(plan, replacementId, timing)
      : "The container was not touched.";
    throw new HttpError(`${getErrorMessage(error)} ${outcome}${tags}`, 502);
  }

  const removed = await removeContainer(device, container.id);
  const done = plan.wasRunning
    ? "Rolled back to previous image and recreated container"
    : "Rolled back to previous image; the container stays stopped, as it was";
  return removed
    ? done
    : `${done}. The replaced container could not be removed: delete ${plan.oldName}, or Docker may start it again.`;
}

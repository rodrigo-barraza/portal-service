// ─── Container Rollback ─────────────────────────────────────
// Every deploy re-tags the outgoing image as `<image>:previous`. A
// rollback swaps `:latest` and `:previous` and replaces the container,
// since Docker binds a container to an image at creation.
//
// The replacement is created under a name of its own while the original
// still runs. The original is only removed once the replacement has kept
// running for a while; until then every failure puts it back, by id.

import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { HttpError } from "@rodrigo-barraza/utilities-library/service";
import { getErrorMessage } from "@rodrigo-barraza/utilities-library";
import type { DeviceEntry } from "../../types.ts";
import {
  DockerClient,
  type DockerResponse,
} from "../../wrappers/DockerClient.ts";
import {
  describeDockerError,
  tryParseDockerError,
} from "../../wrappers/DockerErrors.ts";
import logger from "../../utils/logger.ts";
import type { ContainerInspect } from "./ContainerLifecycle.ts";
import { ensureRunning, inspectContainer } from "./ContainerRunning.ts";
import {
  planReplacement,
  type DockerConfig,
  type OriginalContainer,
  type Replacement,
} from "./ReplacementConfig.ts";
import type { ContainerIdentity } from "./SelfContainer.ts";

/** Creating and stopping can take minutes on a machine short of memory. */
const SLOW_STEP_TIMEOUT_MS = 120_000;

export interface RollbackTiming {
  /** How long the replacement must keep running. */
  watchMs: number;
  pollMs: number;
}

const DEFAULT_TIMING: RollbackTiming = { watchMs: 10_000, pollMs: 1_000 };

interface ImageInspect {
  Id: string;
  Created?: string;
  Size?: number;
  Config?: DockerConfig & { Labels?: Record<string, string> | null };
}

export interface PreviousImageInfo {
  tag: string;
  created: string | null;
  size: number;
  gitSha: string | null;
  gitBranch: string | null;
  buildTime: string | null;
}

interface RollbackPlan {
  device: DeviceEntry;
  imageName: string;
  container: ContainerIdentity;
  /** It ran before, so it has to run after, whatever happens. */
  wasRunning: boolean;
  runningImageId: string;
  previousImageId: string;
  latestImageId: string | null;
  replacement: Replacement;
  /** Names nobody else uses, for the two containers in between. */
  newName: string;
  oldName: string;
}

/** 502 carrying Docker's own message unless the response has one of `okStatuses`. */
function expectStatus(
  response: DockerResponse,
  okStatuses: number[],
  failure: string,
): void {
  if (okStatuses.includes(response.statusCode)) return;
  throw new HttpError(
    `${failure}: ${tryParseDockerError(response.body) || `status ${response.statusCode}`}.`,
    502,
  );
}

async function post(
  device: DeviceEntry,
  requestPath: string,
  okStatuses: number[],
  failure: string,
  options: { timeout?: number; body?: unknown } = {},
): Promise<DockerResponse> {
  let response: DockerResponse;
  try {
    response = await DockerClient.dockerRequest(
      device,
      "POST",
      requestPath,
      options,
    );
  } catch (error: unknown) {
    throw new HttpError(`${failure}: ${describeDockerError(error)}`, 502);
  }
  expectStatus(response, okStatuses, failure);
  return response;
}

async function inspectImage(
  device: DeviceEntry,
  reference: string,
): Promise<ImageInspect | null> {
  const response = await DockerClient.dockerRequest(
    device,
    "GET",
    `/images/${encodeURIComponent(reference)}/json`,
    { timeout: 8_000 },
  );
  if (response.statusCode === 404) return null;
  expectStatus(
    response,
    [200],
    `The image ${reference} could not be inspected`,
  );
  return JSON.parse(response.body) as ImageInspect;
}

/** The `:previous` image a rollback would switch to, or null when there is none. */
export async function getPreviousImage(
  device: DeviceEntry,
  imageName: string,
): Promise<PreviousImageInfo | null> {
  const tag = `${imageName}:previous`;
  const image = await inspectImage(device, tag);
  if (!image) return null;

  const labels = image.Config?.Labels || {};
  return {
    tag,
    created: image.Created || null,
    size: image.Size || 0,
    gitSha: labels["git.sha"] || null,
    gitBranch: labels["git.branch"] || null,
    buildTime: labels["build.time"] || null,
  };
}

// ── Images ──────────────────────────────────────────────────

async function tagImage(
  { device, imageName }: RollbackPlan,
  imageId: string,
  tag: string,
): Promise<void> {
  await post(
    device,
    `/images/${encodeURIComponent(imageId)}/tag?repo=${encodeURIComponent(imageName)}&tag=${tag}`,
    [201],
    `The image could not be tagged as ${imageName}:${tag}`,
  );
}

/** `:previous` becomes what runs now, so a second rollback rolls forward. */
async function swapTags(plan: RollbackPlan): Promise<void> {
  await tagImage(plan, plan.runningImageId, "previous");
  await tagImage(plan, plan.previousImageId, "latest");
}

async function restoreTags(plan: RollbackPlan): Promise<void> {
  const tags: Array<[string, string | null]> = [
    ["latest", plan.latestImageId],
    ["previous", plan.previousImageId],
  ];
  for (const [tag, imageId] of tags) {
    if (!imageId) continue;
    await tagImage(plan, imageId, tag).catch((error: unknown) => {
      logger.error(
        `[Rollback] ${plan.imageName}:${tag} was not put back: ${getErrorMessage(error)}`,
      );
    });
  }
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
      imageId: previous.Id,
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

/** Create the replacement beside the original, stopped, and return its id. */
async function createReplacement(plan: RollbackPlan): Promise<string> {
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
    if (!replacementId) throw new HttpError("Docker gave it no id", 502);
  } catch (error: unknown) {
    // The answer may have been lost after the container was made. Its name
    // holds this rollback's own random part, so what answers to it is ours.
    const orphan = await inspectContainer(device, newName).catch(() => null);
    if (orphan?.Name === `/${newName}`) {
      await removeContainer(device, orphan.Id);
    }
    throw error;
  }

  try {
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
    await removeContainer(device, replacementId);
    throw error;
  }
  return replacementId;
}

/** Throw as soon as the replacement ends, restarts or reports itself unhealthy. */
async function watchReplacement(
  device: DeviceEntry,
  containerId: string,
  { watchMs, pollMs }: RollbackTiming,
): Promise<void> {
  const until = Date.now() + watchMs;
  let missedAfterwards = 0;
  for (;;) {
    await delay(pollMs);
    const isOver = Date.now() >= until;
    let inspect: ContainerInspect;
    try {
      inspect = await inspectContainer(device, containerId);
    } catch (error: unknown) {
      if (isOver && ++missedAfterwards >= 3) {
        throw new HttpError(
          `The replacement could not be checked: ${describeDockerError(error)}`,
          502,
        );
      }
      continue;
    }

    const { State: state = {}, RestartCount: restarts = 0 } = inspect;
    if (!state.Running || state.Restarting || restarts > 0) {
      throw new HttpError(
        `The previous version did not keep running (exit code ${state.ExitCode ?? "unknown"}).`,
        502,
      );
    }
    if (state.Health?.Status === "unhealthy") {
      throw new HttpError("The previous version is unhealthy.", 502);
    }
    if (isOver) return;
  }
}

/** Put the replacement in the original's place, and see that it stays up. */
async function switchOver(
  plan: RollbackPlan,
  replacementId: string,
  timing: RollbackTiming,
): Promise<void> {
  const { device, container } = plan;
  const rename = (id: string, name: string) =>
    post(
      device,
      `/containers/${id}/rename?name=${encodeURIComponent(name)}`,
      [204],
      `A container could not take the name ${name}`,
    );

  if (plan.wasRunning) {
    await post(
      device,
      `/containers/${container.id}/stop?t=10`,
      [204, 304],
      "The running container could not be stopped",
      { timeout: SLOW_STEP_TIMEOUT_MS },
    );
  }
  await rename(container.id, plan.oldName);
  await rename(replacementId, container.name);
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
  await removeContainer(device, replacementId);

  // The answer to a rename may have been lost, so the name is looked up.
  const nameOf = async (reference: string) =>
    inspectContainer(device, reference).catch(() => null);
  if ((await nameOf(container.id))?.Name !== `/${container.name}`) {
    await post(
      device,
      `/containers/${container.id}/rename?name=${encodeURIComponent(container.name)}`,
      [204],
      "The original did not get its name back",
    ).catch((error: unknown) => {
      logger.error(`[Rollback] ${getErrorMessage(error)}`);
    });
  }

  const holder = await nameOf(container.name);
  if (holder && holder.Id !== container.id) {
    return `Another container has taken the name ${container.name} meanwhile, so the original was left stopped as ${plan.oldName}.`;
  }
  const name = holder ? container.name : plan.oldName;
  const misnamed = holder ? "" : ` It is now called ${name}.`;
  if (!wasRunning) {
    return `The original is back, stopped as it was.${misnamed}`;
  }
  return (await ensureRunning(device, container.id, 2 * timing.pollMs))
    ? `The original is back and running.${misnamed}`
    : `The original could NOT be started again. Start ${name} by hand.`;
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
  timing: RollbackTiming = DEFAULT_TIMING,
): Promise<string> {
  const plan = await planRollback(device, imageName, container);
  let replacementId: string | null = null;
  try {
    await swapTags(plan);
    logger.info(`[Rollback] ${container.name} → ${plan.previousImageId}`);
    replacementId = await createReplacement(plan);
    await switchOver(plan, replacementId, timing);
  } catch (error: unknown) {
    await restoreTags(plan);
    const outcome = replacementId
      ? await putBack(plan, replacementId, timing)
      : "The container was not touched.";
    throw new HttpError(`${getErrorMessage(error)} ${outcome}`, 502);
  }

  const removed = await removeContainer(device, container.id);
  const done = plan.wasRunning
    ? "Rolled back to previous image and recreated container"
    : "Rolled back to previous image; the container stays stopped, as it was";
  return removed
    ? done
    : `${done}. The replaced container could not be removed: delete ${plan.oldName}, or Docker may start it again.`;
}

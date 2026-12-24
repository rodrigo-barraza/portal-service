// ─── Is It Really Running ───────────────────────────────────
// Docker 24 ties a stop to the request that asked for it: when that
// request is cut off, it kills the container at once and may never start
// it again. A start sent meanwhile answers "already running" about a
// container that is about to end, so a start is only believed once the
// container has been seen running a moment later.

import { setTimeout as delay } from "node:timers/promises";
import { getErrorMessage } from "@rodrigo-barraza/utilities-library";
import type { DeviceEntry } from "../../types.ts";
import logger from "../../utils/logger.ts";
import {
  DockerClient,
  type DockerCallOptions,
} from "../../wrappers/DockerClient.ts";
import { DockerStatusError } from "../../wrappers/DockerErrors.ts";
import type { ContainerInspect } from "./ContainerLifecycle.ts";

const START_ATTEMPTS = 4;
const LOOKS = 3;

export function inspectPath(reference: string): string {
  return `/containers/${encodeURIComponent(reference)}/json`;
}

export function inspectContainer(
  device: DeviceEntry,
  reference: string,
  options?: DockerCallOptions,
): Promise<ContainerInspect> {
  return DockerClient.dockerGetJson<ContainerInspect>(
    device,
    inspectPath(reference),
    options,
  );
}

/** A container as it was seen, or why there is nothing to see. */
export type Sighting = ContainerInspect | "gone" | "unknown";

/** Certain not to run; of one that cannot be read, nothing is certain. */
export function isKnownToRest(seen: Sighting): boolean {
  if (seen === "gone") return true;
  if (seen === "unknown") return false;
  return seen.State?.Running === false && !seen.State.Restarting;
}

/**
 * A container as it is now. Docker may miss a call while it is busy, so it
 * is asked a few times before the answer is that nobody can tell.
 */
export async function lookAt(
  device: DeviceEntry,
  reference: string,
  pauseMs: number,
): Promise<Sighting> {
  for (let look = 1; ; look++) {
    try {
      return await inspectContainer(device, reference);
    } catch (error: unknown) {
      if (error instanceof DockerStatusError && error.statusCode === 404) {
        return "gone";
      }
      if (look === LOOKS) return "unknown";
      await delay(pauseMs);
    }
  }
}

/** Start a container until it is seen running, as it then is; null when it never was seen so. */
export async function ensureRunning(
  device: DeviceEntry,
  containerId: string,
  settleMs: number = 2_000,
): Promise<ContainerInspect | null> {
  for (let attempt = 1; attempt <= START_ATTEMPTS; attempt++) {
    try {
      const { statusCode, body } = await DockerClient.dockerRequest(
        device,
        "POST",
        `/containers/${containerId}/start`,
      );
      if (statusCode !== 204 && statusCode !== 304) {
        logger.warn(
          `[Docker] Start of ${containerId.slice(0, 12)} answered ${statusCode}: ${body.slice(0, 200)}`,
        );
      }
      await delay(settleMs);
      const inspect = await inspectContainer(device, containerId);
      if (inspect.State?.Running && !inspect.State.Restarting) return inspect;
    } catch (error: unknown) {
      logger.warn(
        `[Docker] Start of ${containerId.slice(0, 12)}, attempt ${attempt}: ${getErrorMessage(error)}`,
      );
      await delay(settleMs);
    }
  }
  return null;
}

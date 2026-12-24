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
import type { ContainerInspect } from "./ContainerLifecycle.ts";

const START_ATTEMPTS = 4;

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

/** Start a container until it is seen running, as it then is; null when it never was. */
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

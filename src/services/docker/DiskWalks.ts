// ─── Docker's Disk Use ──────────────────────────────────────
// /system/df walks every image and volume on the disk: 20–30 s on the NAS,
// more when it is busy. The walks have a schedule of their own, one at a
// time, and the last good one is served with the time it was taken. A
// request neither starts one nor waits for one.

import { HttpError } from "@rodrigo-barraza/utilities-library/service";
import { getErrorMessage, minutes } from "@rodrigo-barraza/utilities-library";
import logger from "../../utils/logger.ts";
import {
  DiskNotMeasuredError,
  DockerAwayError,
  describeDockerError,
} from "../../wrappers/DockerErrors.ts";
import type { DockerTarget } from "./ContainerGuard.ts";
import { dockerTargets, stateOf } from "./DeviceStates.ts";
import { limitDockerCalls } from "./DockerCallLimit.ts";
import { DockerSystemHelper } from "./DockerSystemHelper.ts";

const REFRESH_AFTER_MS = minutes(6 * 60);
const RETRY_AFTER_MS = minutes(30);
const WALK_TIMEOUT_MS = minutes(1.5);

let isWalking = false;

async function walk(target: DockerTarget): Promise<Record<string, unknown>> {
  const { collector } = stateOf(target);
  if (!collector.reachable) {
    throw new DockerAwayError(collector.error ?? "Docker is away.");
  }
  try {
    return await limitDockerCalls(target.device, () =>
      DockerSystemHelper.getSystemInfoForDevice(
        target.id,
        target.device,
        WALK_TIMEOUT_MS,
      ),
    );
  } catch (error: unknown) {
    logger.warn(
      `[DockerStats:${target.id}] Disk walk failed: ${getErrorMessage(error)}`,
    );
    throw error;
  }
}

function isDue(target: DockerTarget): boolean {
  const { collector, disk } = stateOf(target);
  // Its first list tells whether there is a Docker to ask.
  if (collector.isUnanswered) return false;
  // One that was away is walked as soon as it is back, and not before.
  if (disk.error instanceof DockerAwayError) return collector.reachable;
  return disk.isDue(REFRESH_AFTER_MS, RETRY_AFTER_MS);
}

/** Walk the disks that are due, one after the other. */
export async function walkDueDisks(): Promise<void> {
  if (isWalking) return;
  isWalking = true;
  try {
    // Looked up each time: the registry may change in the middle of a walk.
    for (
      let target = dockerTargets().find(isDue);
      target;
      target = dockerTargets().find(isDue)
    ) {
      const next = target;
      await stateOf(next).disk.refresh(() => walk(next));
    }
  } finally {
    isWalking = false;
  }
}

/** The last good walk of a device; throws the reason why there is none. */
function lastWalk(target: DockerTarget): Record<string, unknown> {
  const { disk } = stateOf(target);
  if (disk.readAt === 0) throw disk.error ?? new DiskNotMeasuredError();
  return {
    ...disk.value,
    collectedAt: new Date(disk.readAt).toISOString(),
  };
}

function unread(failures: string[]): HttpError {
  return new HttpError(
    `Docker's disk use could not be read. ${failures.join(" ")}`,
    502,
  );
}

/** One device's disk use; throws a 503 before its first walk, a 502 after one that failed. */
export function diskUseOf(deviceId: string): Record<string, unknown> {
  const [target] = dockerTargets(deviceId);
  if (!target) throw new HttpError(`Unknown Docker device: ${deviceId}`, 404);
  try {
    return lastWalk(target);
  } catch (error: unknown) {
    if (error instanceof DiskNotMeasuredError) throw error;
    throw unread([`${target.device.name}: ${describeDockerError(error)}`]);
  }
}

/** Every device with a walk to show, and a sentence for each without. */
export function allDiskUse(): {
  systems: Record<string, unknown>[];
  failures: string[];
} {
  const systems: Record<string, unknown>[] = [];
  const failures: string[] = [];
  let pending: DiskNotMeasuredError | null = null;
  for (const target of dockerTargets()) {
    const { name } = target.device;
    try {
      systems.push({ deviceName: name, ...lastWalk(target) });
    } catch (error: unknown) {
      if (error instanceof DiskNotMeasuredError) pending = error;
      failures.push(`${name}: ${describeDockerError(error)}`);
    }
  }
  if (systems.length === 0 && failures.length > 0) {
    throw pending ?? unread(failures);
  }
  return { systems, failures };
}

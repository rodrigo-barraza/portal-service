// ─── Container Directory ────────────────────────────────────
// The latest container list, by device, for the health verdicts. Reads
// what DockerStatsService already collects; asks Docker nothing itself.

import { getErrorMessage } from "@rodrigo-barraza/utilities-library";
import { CONTAINER_LIST_MAX_AGE_MS } from "../../config.ts";
import type { ContainerStats } from "../../types.ts";
import logger from "../../utils/logger.ts";
import DockerStatsService from "../DockerStatsService.ts";

/** The parts of a container a verdict reads. */
export type ContainerReading = Pick<
  ContainerStats,
  | "id"
  | "name"
  | "device"
  | "state"
  | "status"
  | "created"
  | "ports"
  | "lifecycle"
  | "protected"
>;

let containersByDevice = new Map<string, ContainerReading[]>();
/** When each device's list was read from its Docker. */
let readAtMsByDevice = new Map<string, number>();

/**
 * Take over the lists as they are held now, and have older ones read anew
 * beside it. `first` waits a moment for those of a Docker never read.
 */
export async function refreshContainers(
  waits: { first?: boolean } = {},
): Promise<void> {
  try {
    const containers = await DockerStatsService.getAll(undefined, waits);
    const readAt = new Map(
      DockerStatsService.getDeviceReadings().flatMap(
        ({ deviceId, sampledAt }) =>
          sampledAt ? [[deviceId, Date.parse(sampledAt)]] : [],
      ),
    );
    containersByDevice = new Map(
      [...readAt.keys()].map((deviceId) => [
        deviceId,
        containers.filter(({ device }) => device === deviceId),
      ]),
    );
    readAtMsByDevice = readAt;
  } catch (error: unknown) {
    // Verdicts go on with the last lists, and call them old in time
    logger.warn(
      `[ContainerDirectory] Containers not taken over: ${getErrorMessage(error)}`,
    );
  }
}

/** A health round's probes, with the containers read beside them known at its end. */
export async function probeBesideContainers<T>(
  probe: () => Promise<T>,
): Promise<T> {
  const [result] = await Promise.all([
    probe(),
    refreshContainers({ first: true }),
  ]);
  await refreshContainers();
  return result;
}

/**
 * Containers per device id. A device whose Docker was never read is absent:
 * nothing is known about it, which is not the same as "runs nothing".
 */
export function knownContainers(): ReadonlyMap<string, ContainerReading[]> {
  return containersByDevice;
}

/**
 * Devices whose list is too old to say what runs there now. One missed read
 * doesn't make it so, or a busy Docker would turn verdicts back and forth.
 */
export function staleDevices(): ReadonlySet<string> {
  const oldestMs = Date.now() - CONTAINER_LIST_MAX_AGE_MS;
  return new Set(
    [...readAtMsByDevice]
      .filter(([, atMs]) => atMs < oldestMs)
      .map(([deviceId]) => deviceId),
  );
}

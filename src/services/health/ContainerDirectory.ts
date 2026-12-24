// ─── Container Directory ────────────────────────────────────
// The latest container list, by device, for the health verdicts. Reads
// what DockerStatsService already collects; asks Docker nothing itself.

import { withTimeoutFallback } from "@rodrigo-barraza/utilities-library";
import { CONTAINER_LIST_MAX_AGE_MS } from "../../config.ts";
import DockerStatsService from "../DockerStatsService.ts";
import type { ContainerStats } from "../../types.ts";

/** The parts of a container a verdict reads. `lifecycle` and `protected` are absent where the collector doesn't report them. */
export type ContainerReading = Pick<
  ContainerStats,
  "name" | "device" | "state" | "status" | "ports"
> & {
  lifecycle?: {
    startedAt: string | null;
    finishedAt: string | null;
    exitCode: number | null;
    oomKilled?: boolean;
    health: string | null;
  } | null;
  protected?: boolean;
};

// A stalled Docker must not hold up /services or a health round; the last
// list serves until it answers.
const READ_TIMEOUT_MS = 2_000;

let containersByDevice = new Map<string, ContainerReading[]>();
/** When each device's list was really read from its Docker. */
let readAtMsByDevice = new Map<string, number>();

interface ContainerCollector {
  getAll: () => Promise<ContainerReading[]>;
  /** Absent where the collector doesn't keep the time of its readings. */
  getDeviceReadings?: () => Array<{
    deviceId: string;
    sampledAt: string | null;
  }>;
}

/**
 * The collector goes on serving the last list of a Docker that stopped
 * answering. Where it doesn't say from when that is, the same objects
 * handed out again are the same reading.
 */
function readAtMs(
  deviceId: string,
  containers: ContainerReading[],
  sampledAt: string | null | undefined,
): number {
  if (sampledAt) return Date.parse(sampledAt);
  const isSameReading = containersByDevice.get(deviceId)?.[0] === containers[0];
  return (isSameReading && readAtMsByDevice.get(deviceId)) || Date.now();
}

const collector: ContainerCollector = DockerStatsService;

export async function refreshContainers(): Promise<void> {
  const containers: ContainerReading[] | null = await withTimeoutFallback(
    collector.getAll().catch(() => null),
    READ_TIMEOUT_MS,
    null,
  );
  if (!containers) return;

  const next = new Map<string, ContainerReading[]>();
  for (const container of containers) {
    const onDevice = next.get(container.device) ?? [];
    onDevice.push(container);
    next.set(container.device, onDevice);
  }

  const sampledAt = new Map(
    collector
      .getDeviceReadings?.()
      .map((reading) => [reading.deviceId, reading.sampledAt]),
  );
  readAtMsByDevice = new Map(
    [...next].map(([deviceId, onDevice]) => [
      deviceId,
      readAtMs(deviceId, onDevice, sampledAt.get(deviceId)),
    ]),
  );
  containersByDevice = next;
}

/**
 * Containers per device id. A device whose Docker gave nothing is absent:
 * nothing is known about it, which is not the same as "runs nothing".
 */
export function knownContainers(): ReadonlyMap<string, ContainerReading[]> {
  return containersByDevice;
}

/** Devices whose list is too old to say what runs there now. */
export function staleDevices(): ReadonlySet<string> {
  const oldestMs = Date.now() - CONTAINER_LIST_MAX_AGE_MS;
  return new Set(
    [...readAtMsByDevice]
      .filter(([, atMs]) => atMs < oldestMs)
      .map(([deviceId]) => deviceId),
  );
}

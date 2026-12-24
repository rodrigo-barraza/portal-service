// ─── Container Directory ────────────────────────────────────
// The latest container list, by device, for the health verdicts. Reads
// what DockerStatsService already collects; asks Docker nothing itself.

import { withTimeoutFallback } from "@rodrigo-barraza/utilities-library";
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

export async function refreshContainers(): Promise<void> {
  const containers: ContainerReading[] | null = await withTimeoutFallback(
    DockerStatsService.getAll().catch(() => null),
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
  containersByDevice = next;
}

/**
 * Containers per device id. A device whose Docker gave nothing is absent:
 * nothing is known about it, which is not the same as "runs nothing".
 */
export function knownContainers(): ReadonlyMap<string, ContainerReading[]> {
  return containersByDevice;
}

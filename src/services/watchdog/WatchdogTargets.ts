// ─── Watchdog Targets ───────────────────────────────────────
// What the watchdog watches: the registries' entries that can page at all,
// the device each is on, and since when it is down.

import { DEVICES, INFRASTRUCTURE, PROJECTS } from "../../config.ts";
import type { HealthVerdict } from "../../types.ts";
import InfrastructureRegistryService from "../InfrastructureRegistryService.ts";
import ServiceRegistryService from "../ServiceRegistryService.ts";
import type { WatchdogDevice } from "./WatchdogState.ts";

/** One target's observed health for an evaluation pass. */
export interface ObservedTarget {
  id: string;
  name: string;
  kind: "service" | "infrastructure";
  device: WatchdogDevice | null;
  /** null = not yet checked (stays pending). */
  healthy: boolean | null;
  /** It counts as healthy, but its last check failed. */
  missedCheck?: boolean;
  /** When it was last asked; null when it wasn't. */
  checkedAtMs?: number | null;
  reason: string | null;
  /** When it really went down, where its container says so. */
  downSinceMs?: number | null;
}

export interface PushTarget {
  id: string;
  name: string;
  device: WatchdogDevice | null;
}

function deviceOf(deviceId: string | undefined): WatchdogDevice | null {
  if (!deviceId) return null;
  return { id: deviceId, name: DEVICES[deviceId]?.name ?? deviceId };
}

function toHealthy(status: HealthVerdict["status"]): boolean | null {
  return status === "unknown" ? null : status === "healthy";
}

function checkedAtMs({ checkedAt }: { checkedAt: string | null }) {
  return checkedAt ? Date.parse(checkedAt) : null;
}

function stoppedSinceMs({ container }: HealthVerdict): number | null {
  return container?.state === "exited" && container.finishedAt
    ? Date.parse(container.finishedAt)
    : null;
}

/** Every entry the health rounds watch, with its verdict. */
export function readPullTargets(): ObservedTarget[] {
  const services = ServiceRegistryService.list()
    .filter((status) => {
      const project = PROJECTS[status.id];
      // Push targets alert via heartbeat staleness; "off" opts out.
      return (
        status.status !== "unmonitored" &&
        project?.watchdog !== "push" &&
        project?.watchdog !== "off"
      );
    })
    .map((status) => ({
      id: status.id,
      name: status.name,
      kind: "service" as const,
      device: deviceOf(PROJECTS[status.id]?.device),
      healthy: toHealthy(status.status),
      missedCheck: status.healthy && status.error !== null,
      checkedAtMs: checkedAtMs(status),
      reason: status.statusReason,
      downSinceMs: stoppedSinceMs(status),
    }));

  const infrastructure = InfrastructureRegistryService.list()
    .filter(
      (status) =>
        status.status !== "unmonitored" &&
        INFRASTRUCTURE[status.id]?.watchdog !== "off",
    )
    .map((status) => ({
      id: `infra:${status.id}`,
      name: status.name,
      kind: "infrastructure" as const,
      device: deviceOf(INFRASTRUCTURE[status.id]?.device),
      healthy: toHealthy(status.status),
      missedCheck: status.healthy && status.error !== null,
      checkedAtMs: checkedAtMs(status),
      reason: status.statusReason,
      downSinceMs: stoppedSinceMs(status),
    }));

  return [...services, ...infrastructure];
}

/** Every project that sends heartbeats instead. */
export function readPushTargets(): PushTarget[] {
  return Object.entries(PROJECTS)
    .filter(([, project]) => project.watchdog === "push")
    .map(([id, project]) => ({
      id,
      name: project.name,
      device: deviceOf(project.device),
    }));
}

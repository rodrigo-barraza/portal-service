// ─── Watchdog State ─────────────────────────────────────────
// What the watchdog remembers of each target and each device. Alerts are
// derived from this state (WatchdogPlan) and marked in it only once they
// were delivered, so whatever was not delivered is still due.

export type WatchdogMode = "push" | "pull";
export type WatchdogStatus = "pending" | "up" | "down";

export interface WatchdogDevice {
  id: string;
  name: string;
}

export interface WatchdogState {
  id: string;
  name: string;
  kind: "service" | "infrastructure";
  mode: WatchdogMode;
  /** The machine it runs on; null when it isn't known. */
  device: WatchdogDevice | null;
  status: WatchdogStatus;
  /** Last successful push heartbeat (push mode only), epoch ms. */
  lastHeartbeatAtMs: number | null;
  /** When this process began to listen for a target it only knows from the store. */
  listeningSinceMs: number | null;
  /** When the current unhealthy stretch started, epoch ms. */
  unhealthySinceMs: number | null;
  /** When the watchdog first saw it, which may be later than it started. */
  noticedDownAtMs: number | null;
  /** Whether the current down episode was announced (delivered, not just due). */
  alertedDown: boolean;
  /** Whether a device-wide alert speaks for it, so it gets none of its own. */
  coveredByDevice: boolean;
  /** Length of the outage that ended, for the recovery message. */
  recoveredAfterMs: number | null;
  /** Last down alert, epoch ms — enforces the alert cooldown. */
  lastDownAlertAtMs: number | null;
  lastReason: string | null;
}

/** A device, once most of it failed together. */
export interface DeviceOutage extends WatchdogDevice {
  open: boolean;
  sinceMs: number;
  /** Since when at most half of the device is failing, while the outage is open. */
  calmSinceMs: number | null;
  lastAlertAtMs: number;
}

export function newState(
  target: Pick<WatchdogState, "id" | "name" | "kind" | "mode" | "device">,
): WatchdogState {
  return {
    ...target,
    status: "pending",
    lastHeartbeatAtMs: null,
    listeningSinceMs: null,
    unhealthySinceMs: null,
    noticedDownAtMs: null,
    alertedDown: false,
    coveredByDevice: false,
    recoveredAfterMs: null,
    lastDownAlertAtMs: null,
    lastReason: null,
  };
}

/** `sinceMs`: when it really failed, where something other than our checks knows it. */
export function observeDown(
  state: WatchdogState,
  nowMs: number,
  reason: string,
  sinceMs: number | null = null,
): void {
  state.noticedDownAtMs ??= nowMs;
  state.unhealthySinceMs = Math.min(
    state.unhealthySinceMs ?? nowMs,
    sinceMs ?? nowMs,
  );
  state.status = "down";
  state.lastReason = reason;
}

export function observeUp(state: WatchdogState, nowMs: number): void {
  if (state.unhealthySinceMs !== null)
    state.recoveredAfterMs = nowMs - state.unhealthySinceMs;
  state.status = "up";
  state.unhealthySinceMs = null;
  state.noticedDownAtMs = null;
}

/**
 * Take over what a previous process knew. `live` is what this one already
 * learned when the store could only be read after a few passes.
 */
export function adoptState(
  live: WatchdogState | undefined,
  saved: WatchdogState,
  nowMs: number,
): WatchdogState {
  if (!live || live.status === "pending")
    return { ...saved, listeningSinceMs: nowMs };

  live.lastHeartbeatAtMs ??= saved.lastHeartbeatAtMs;
  live.lastDownAlertAtMs ??= saved.lastDownAlertAtMs;
  live.alertedDown ||= saved.alertedDown;
  live.coveredByDevice ||= saved.coveredByDevice;
  if (live.status === "down") {
    live.unhealthySinceMs = saved.unhealthySinceMs ?? live.unhealthySinceMs;
    live.noticedDownAtMs = saved.noticedDownAtMs ?? live.noticedDownAtMs;
  } else {
    live.recoveredAfterMs =
      saved.unhealthySinceMs === null
        ? saved.recoveredAfterMs
        : nowMs - saved.unhealthySinceMs;
  }
  return live;
}

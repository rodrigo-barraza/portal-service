// ─── Watchdog State ─────────────────────────────────────────
// What the watchdog remembers of each target and each device. Alerts are
// derived from this state (WatchdogPlan) and marked in it only once they
// were delivered, so whatever was not delivered is still due.

import { MILLISECONDS_PER_MINUTE } from "@rodrigo-barraza/utilities-library";

// How long what a previous process saw of a target stands, while this one
// has not had its first look: a health round over a host that is down, or
// a pusher's next beat, takes a minute or two.
export const FIRST_LOOK_MS = 5 * MILLISECONDS_PER_MINUTE;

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
  /** Whether there is a reading of it now. Without one nothing is announced, neither down nor up. */
  isObserved: boolean;
  /**
   * When it was first seen failing. Set while it still counts as up, it
   * missed one check and the next one decides.
   */
  firstFailedAtMs: number | null;
  /** When it was last asked (pull mode only), epoch ms. */
  checkedAtMs: number | null;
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

/**
 * A device, once most of it failed together.
 * - `pending`: its message is due but wasn't taken yet.
 * - `open`: it was told, and the device isn't back.
 * - `over`: kept for its cooldown.
 */
export interface DeviceOutage extends WatchdogDevice {
  phase: "pending" | "open" | "over";
  sinceMs: number;
  /** Since when at most half of the device is failing, while the outage is open. */
  calmSinceMs: number | null;
  /** Last time it was told; null when it never was. */
  lastAlertAtMs: number | null;
}

export function newState(
  target: Pick<WatchdogState, "id" | "name" | "kind" | "mode" | "device">,
): WatchdogState {
  return {
    ...target,
    status: "pending",
    isObserved: false,
    firstFailedAtMs: null,
    checkedAtMs: null,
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
  state.firstFailedAtMs ??= nowMs;
  state.noticedDownAtMs ??= nowMs;
  state.unhealthySinceMs = Math.min(
    state.unhealthySinceMs ?? nowMs,
    sinceMs ?? nowMs,
  );
  state.status = "down";
  state.isObserved = true;
  state.lastReason = reason;
}

/** Whether one that counts as up missed its last check, for the next one to decide. */
export function noteCheck(
  state: WatchdogState,
  nowMs: number,
  isMissed: boolean,
): void {
  state.firstFailedAtMs = isMissed ? (state.firstFailedAtMs ?? nowMs) : null;
}

export function observeUp(
  state: WatchdogState,
  nowMs: number,
  missedCheck = false,
): void {
  if (state.unhealthySinceMs !== null)
    state.recoveredAfterMs = nowMs - state.unhealthySinceMs;
  state.status = "up";
  state.isObserved = true;
  noteCheck(state, nowMs, missedCheck);
  state.unhealthySinceMs = null;
  state.noticedDownAtMs = null;
}

/** Restored from the store, and this process has yet to look at it. */
export function isAwaited(state: WatchdogState, nowMs: number): boolean {
  return (
    !state.isObserved &&
    state.listeningSinceMs !== null &&
    nowMs - state.listeningSinceMs < FIRST_LOOK_MS
  );
}

/**
 * There is no reading of it: its address changed, or something else answers
 * there. A failure nobody was told of is forgotten, so that a new one has
 * to be confirmed anew; one that was told stands until it is seen up.
 */
export function observeNothing(state: WatchdogState, nowMs: number): void {
  if (isAwaited(state, nowMs)) return;
  state.isObserved = false;
  state.firstFailedAtMs = null;
  if (state.alertedDown) return;
  state.status = "pending";
  state.unhealthySinceMs = null;
  state.noticedDownAtMs = null;
  state.lastReason = null;
}

/**
 * Another way of watching knows nothing of what the last one saw. Only an
 * outage that was told is kept, for its recovery to be told as well.
 */
export function switchMode(state: WatchdogState, mode: WatchdogMode): void {
  const { alertedDown, coveredByDevice, unhealthySinceMs, lastDownAlertAtMs } =
    state;
  Object.assign(
    state,
    newState({ ...state, mode }),
    { lastDownAlertAtMs },
    alertedDown ? { alertedDown, coveredByDevice, unhealthySinceMs } : {},
  );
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
    return {
      ...saved,
      isObserved: false,
      listeningSinceMs: nowMs,
    };

  if (saved.mode !== live.mode) switchMode(saved, live.mode);
  live.lastHeartbeatAtMs ??= saved.lastHeartbeatAtMs;
  live.lastDownAlertAtMs ??= saved.lastDownAlertAtMs;
  live.alertedDown ||= saved.alertedDown;
  live.coveredByDevice ||= saved.coveredByDevice;
  if (live.status === "down") {
    live.unhealthySinceMs = saved.unhealthySinceMs ?? live.unhealthySinceMs;
    live.noticedDownAtMs = saved.noticedDownAtMs ?? live.noticedDownAtMs;
    live.firstFailedAtMs = saved.firstFailedAtMs ?? live.firstFailedAtMs;
  } else {
    live.recoveredAfterMs =
      saved.unhealthySinceMs === null
        ? saved.recoveredAfterMs
        : nowMs - saved.unhealthySinceMs;
  }
  return live;
}

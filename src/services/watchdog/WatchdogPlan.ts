// ─── Watchdog Plan ──────────────────────────────────────────
// What is due to be said, worked out from the state alone. Planning sends
// and marks nothing: WatchdogService applies an alert's `delivered` once
// the webhook took it, and an alert that failed is simply due again.

import {
  deviceBackLine,
  deviceDownLine,
  downLine,
  recoveredLine,
} from "./WatchdogMessages.ts";
import {
  isAwaited,
  type DeviceOutage,
  type WatchdogDevice,
  type WatchdogState,
} from "./WatchdogState.ts";

export interface AlertTimings {
  /** A pusher silent for longer is down, and late from half of it on. */
  pushGraceMs: number;
  /** Pull targets must stay unhealthy this long before alerting. */
  confirmDownMs: number;
  /** Minimum gap between down alerts for one target, or one device. */
  alertCooldownMs: number;
  /** Failures noticed within this span count as one outage of their device. */
  deviceOutageWindowMs: number;
  /** How long an alert waits for others failing on its device; for one that began within it, until it is confirmed or up. */
  deviceHoldMs: number;
  /** How old a pusher's failure must be when others are watched on its device. */
  reportSettleMs: number;
  /** How long most of a device must hold before it is called back. */
  deviceCalmMs: number;
}

/**
 * What is being planned for: a pass, which looked at every device whole, or
 * one heartbeat in between, when the rest of its device may be about to
 * report as well.
 */
export type PlanOccasion = "pass" | "heartbeat";

export interface Alert {
  line: string;
  /** Marks the state once the message was taken. */
  delivered: (nowMs: number) => void;
}

/** From when a failure counts, or null when none is being observed. */
function confirmedAtMs(
  state: WatchdogState,
  timings: AlertTimings,
): number | null {
  if (
    !state.isObserved ||
    state.status !== "down" ||
    state.noticedDownAtMs === null
  )
    return null;
  // Heartbeat silence already outlasted its grace, and a /fail report is a
  // confirmed problem by itself.
  return state.mode === "push"
    ? state.noticedDownAtMs
    : state.noticedDownAtMs + timings.confirmDownMs;
}

function isConfirmed(
  state: WatchdogState,
  timings: AlertTimings,
  nowMs: number,
): boolean {
  const atMs = confirmedAtMs(state, timings);
  return atMs !== null && nowMs >= atMs;
}

/** Its status is a reading, this process's or, right after a start, the saved one. */
function isKnown(state: WatchdogState, nowMs: number): boolean {
  return (
    state.status !== "pending" && (state.isObserved || isAwaited(state, nowMs))
  );
}

function watchedOn(onDevice: WatchdogState[], nowMs: number): WatchdogState[] {
  return onDevice.filter((state) => isKnown(state, nowMs));
}

/**
 * The failures that together are an outage of their device: more than half
 * of what is watched on it, all noticed since `sinceMs`, by default within
 * one window. Null otherwise. The window is wider than one pass because
 * services take one more health round than infrastructure to be called down.
 * A single failure is never a device's outage, even on a device with one
 * target.
 */
export function deviceOutageMembers(
  onDevice: WatchdogState[],
  timings: AlertTimings,
  nowMs: number,
  sinceMs: number = nowMs - timings.deviceOutageWindowMs,
): WatchdogState[] | null {
  const watched = watchedOn(onDevice, nowMs);
  const together = watched.filter(
    (state) =>
      isConfirmed(state, timings, nowMs) && state.noticedDownAtMs! >= sinceMs,
  );
  return together.length >= 2 && together.length * 2 > watched.length
    ? together
    : null;
}

function groupByDevice(
  states: WatchdogState[],
): Map<string, { device: WatchdogDevice; onDevice: WatchdogState[] }> {
  const groups = new Map<
    string,
    { device: WatchdogDevice; onDevice: WatchdogState[] }
  >();
  for (const state of states) {
    if (!state.device) continue;
    const group = groups.get(state.device.id) ?? {
      device: state.device,
      onDevice: [],
    };
    group.onDevice.push(state);
    groups.set(state.device.id, group);
  }
  return groups;
}

function absorbIntoOutage(
  outage: DeviceOutage,
  onDevice: WatchdogState[],
  nowMs: number,
): void {
  const watched = watchedOn(onDevice, nowMs);
  if (watched.length === 0) return;

  for (const state of watched) {
    if (!state.isObserved) continue;
    if (state.status === "down" && !state.alertedDown) {
      state.alertedDown = true;
      state.coveredByDevice = true;
      state.lastDownAlertAtMs = nowMs;
    } else if (state.status === "up" && state.coveredByDevice) {
      state.alertedDown = false;
      state.coveredByDevice = false;
    }
  }

  const failing = watched.filter((state) => state.status === "down");
  outage.calmSinceMs =
    failing.length * 2 > watched.length ? null : (outage.calmSinceMs ?? nowMs);
}

/**
 * Bring each device's outage up to date before planning. One that begins is
 * pending from then on, however long the webhook refuses it: measured from
 * each try, its failures would grow too old to count as one outage. One
 * that is open takes in what changes on its device, which needs no message.
 */
export function updateOutages(
  states: WatchdogState[],
  outages: Map<string, DeviceOutage>,
  timings: AlertTimings,
  nowMs: number,
): void {
  for (const { device, onDevice } of groupByDevice(states).values()) {
    const outage = outages.get(device.id);
    if (outage?.phase === "open") {
      absorbIntoOutage(outage, onDevice, nowMs);
      continue;
    }

    const isPending = outage?.phase === "pending";
    const members = deviceOutageMembers(
      onDevice,
      timings,
      nowMs,
      isPending ? outage.sinceMs : undefined,
    );
    if (isPending) {
      // One that was saved stands until all that failed was looked at again
      const isUndecided = onDevice.some(
        (state) => state.status === "down" && isAwaited(state, nowMs),
      );
      if (!members && !isUndecided) outage.phase = "over";
    } else if (members?.some((state) => !state.alertedDown)) {
      outages.set(device.id, {
        ...device,
        phase: "pending",
        sinceMs: Math.min(...members.map((state) => state.noticedDownAtMs!)),
        calmSinceMs: null,
        lastAlertAtMs: outage?.lastAlertAtMs ?? null,
      });
    }
  }
}

/** Seen failing, but neither confirmed nor told of yet. */
function isUndecided(
  state: WatchdogState,
  timings: AlertTimings,
  nowMs: number,
): boolean {
  return (
    state.firstFailedAtMs !== null &&
    !state.alertedDown &&
    !isConfirmed(state, timings, nowMs)
  );
}

/** When an undecided one is confirmed or called down, unless it recovers first. */
function decidedAtMs(state: WatchdogState, timings: AlertTimings): number {
  if (state.status === "down")
    return state.noticedDownAtMs! + timings.confirmDownMs;
  const untilNextCheckMs =
    state.mode === "push" ? timings.pushGraceMs / 2 : timings.deviceHoldMs;
  return state.firstFailedAtMs! + untilNextCheckMs;
}

/**
 * Whether one that seems up was last asked before the pusher failed. Health
 * rounds are a minute apart, so what failed with it may not show yet.
 */
function isYetToBeAsked(other: WatchdogState, pusher: WatchdogState): boolean {
  return (
    other.status === "up" &&
    other.checkedAtMs !== null &&
    other.checkedAtMs <= pusher.unhealthySinceMs!
  );
}

/**
 * Whether a target's alert waits: others on its device are failing too but
 * aren't confirmed yet, or may be about to report it, and one message may
 * soon speak for all of them. It waits for each until that is decided, but
 * only for those that began within the hold: on a busy device something may
 * always be about to fail.
 */
function isHeld(
  state: WatchdogState,
  onDevice: WatchdogState[],
  timings: AlertTimings,
  nowMs: number,
): boolean {
  const dueAtMs = confirmedAtMs(state, timings);
  if (dueAtMs === null) return false;
  if (state.mode === "push" && nowMs < dueAtMs + timings.reportSettleMs)
    return onDevice.length > 1;
  const holdEndsAtMs = dueAtMs + timings.deviceHoldMs;
  if (
    state.mode === "push" &&
    nowMs < holdEndsAtMs &&
    onDevice.some((other) => isYetToBeAsked(other, state))
  )
    return true;
  return onDevice.some(
    (other) =>
      isUndecided(other, timings, nowMs) &&
      other.firstFailedAtMs! < holdEndsAtMs &&
      nowMs < Math.max(holdEndsAtMs, decidedAtMs(other, timings)),
  );
}

function planDeviceBack(
  outage: DeviceOutage,
  onDevice: WatchdogState[],
  timings: AlertTimings,
  nowMs: number,
): Alert | null {
  const stillDown = onDevice.filter(
    (state) => state.coveredByDevice && isKnown(state, nowMs),
  );
  // A machine coming back brings its containers up over a few minutes;
  // waiting for them keeps the message from listing half of them as down.
  const isBack =
    outage.calmSinceMs !== null &&
    (stillDown.length === 0 ||
      nowMs - outage.calmSinceMs >= timings.deviceCalmMs);
  if (!isBack) return null;

  return {
    line: deviceBackLine(outage, stillDown, nowMs),
    delivered: () => {
      outage.phase = "over";
      // The message named them as still down, so each now gets its own recovery.
      for (const state of onDevice) state.coveredByDevice = false;
    },
  };
}

function planDeviceDown(
  outage: DeviceOutage,
  members: WatchdogState[],
  watched: number,
): Alert {
  return {
    line: deviceDownLine(outage.name, members, watched),
    delivered: (nowMs) => {
      outage.phase = "open";
      outage.lastAlertAtMs = nowMs;
      for (const state of members) {
        state.alertedDown = true;
        state.coveredByDevice = true;
        state.lastDownAlertAtMs = nowMs;
      }
    },
  };
}

function planTarget(
  state: WatchdogState,
  timings: AlertTimings,
  nowMs: number,
): Alert | null {
  if (!state.isObserved) return null;
  if (state.status === "up" && state.alertedDown) {
    return {
      line: recoveredLine(state),
      delivered: () => {
        state.alertedDown = false;
        state.coveredByDevice = false;
      },
    };
  }

  const inCooldown =
    state.lastDownAlertAtMs !== null &&
    nowMs - state.lastDownAlertAtMs < timings.alertCooldownMs;
  if (state.alertedDown || inCooldown || !isConfirmed(state, timings, nowMs))
    return null;
  return {
    line: downLine(state),
    delivered: (deliveredAtMs) => {
      state.alertedDown = true;
      state.lastDownAlertAtMs = deliveredAtMs;
    },
  };
}

/** The message for a device as a whole, when one is due. */
function planDevice(
  outage: DeviceOutage,
  onDevice: WatchdogState[],
  timings: AlertTimings,
  nowMs: number,
  occasion: PlanOccasion,
): Alert | null {
  if (outage.phase === "open")
    return planDeviceBack(outage, onDevice, timings, nowMs);
  if (outage.phase !== "pending" || occasion !== "pass") return null;

  const inCooldown =
    outage.lastAlertAtMs !== null &&
    nowMs - outage.lastAlertAtMs < timings.alertCooldownMs;
  const members = deviceOutageMembers(onDevice, timings, nowMs, outage.sinceMs);
  return members && !inCooldown
    ? planDeviceDown(outage, members, watchedOn(onDevice, nowMs).length)
    : null;
}

/** Whether a target says nothing of its own now, for the sake of its device. */
function leavesItToDevice(
  state: WatchdogState,
  outage: DeviceOutage | undefined,
  onDevice: WatchdogState[],
  timings: AlertTimings,
  nowMs: number,
  occasion: PlanOccasion,
): boolean {
  if (state.status !== "down" || outage?.phase === "open") return false;
  if (occasion === "heartbeat" && onDevice.length > 1) return true;
  // Its message speaks for them, also while its cooldown holds it back
  if (outage?.phase === "pending")
    return (state.noticedDownAtMs ?? 0) >= outage.sinceMs;
  return isHeld(state, onDevice, timings, nowMs);
}

/**
 * Every message due now: devices first, then the targets no device speaks
 * for. A heartbeat brings out recoveries, and failures only where nothing
 * else is watched on the device; the rest waits for the next pass.
 */
export function planAlerts(
  states: WatchdogState[],
  outages: Map<string, DeviceOutage>,
  timings: AlertTimings,
  nowMs: number,
  occasion: PlanOccasion = "pass",
): Alert[] {
  const alerts: Alert[] = [];
  const spokenFor = new Set<WatchdogState>();

  for (const { device, onDevice } of groupByDevice(states).values()) {
    const outage = outages.get(device.id);
    const alert =
      outage && planDevice(outage, onDevice, timings, nowMs, occasion);
    if (alert) alerts.push(alert);
    for (const state of onDevice) {
      if (leavesItToDevice(state, outage, onDevice, timings, nowMs, occasion))
        spokenFor.add(state);
    }
  }

  for (const state of states) {
    if (spokenFor.has(state)) continue;
    const alert = planTarget(state, timings, nowMs);
    if (alert) alerts.push(alert);
  }
  return alerts;
}

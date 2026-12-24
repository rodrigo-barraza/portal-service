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
import type {
  DeviceOutage,
  WatchdogDevice,
  WatchdogState,
} from "./WatchdogState.ts";

export interface AlertTimings {
  /** Pull targets must stay unhealthy this long before alerting. */
  confirmDownMs: number;
  /** Minimum gap between down alerts for one target, or one device. */
  alertCooldownMs: number;
  /** Failures noticed within this span count as one outage of their device. */
  deviceOutageWindowMs: number;
  /** How long most of a device must hold before it is called back. */
  deviceCalmMs: number;
}

export interface Alert {
  line: string;
  /** Marks the state once the message was taken. */
  delivered: (nowMs: number) => void;
}

function isConfirmed(
  state: WatchdogState,
  timings: AlertTimings,
  nowMs: number,
): boolean {
  if (state.status !== "down" || state.noticedDownAtMs === null) return false;
  // Heartbeat silence already outlasted its grace, and a /fail report is a
  // confirmed problem by itself.
  return (
    state.mode === "push" ||
    nowMs - state.noticedDownAtMs >= timings.confirmDownMs
  );
}

/**
 * The failures that together are an outage of their device: more than half
 * of what is watched on it, noticed within one window. Null otherwise. The
 * window is wider than one pass because services take one more health round
 * than infrastructure to be called down. A single failure is never a
 * device's outage, even on a device with one target.
 */
export function deviceOutageMembers(
  onDevice: WatchdogState[],
  timings: AlertTimings,
  nowMs: number,
): WatchdogState[] | null {
  const watched = onDevice.filter((state) => state.status !== "pending");
  const together = watched.filter(
    (state) =>
      isConfirmed(state, timings, nowMs) &&
      nowMs - state.noticedDownAtMs! <= timings.deviceOutageWindowMs,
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
  for (const state of onDevice) {
    if (state.status === "down" && !state.alertedDown) {
      state.alertedDown = true;
      state.coveredByDevice = true;
      state.lastDownAlertAtMs = nowMs;
    } else if (state.status === "up" && state.coveredByDevice) {
      state.alertedDown = false;
      state.coveredByDevice = false;
    }
  }

  const watched = onDevice.filter((state) => state.status !== "pending");
  const failing = watched.filter((state) => state.status === "down");
  outage.calmSinceMs =
    failing.length * 2 > watched.length ? null : (outage.calmSinceMs ?? nowMs);
}

/** Fold what changed on a device into its open outage: no message is due for any of it. */
export function absorbIntoOutages(
  states: WatchdogState[],
  outages: Map<string, DeviceOutage>,
  nowMs: number,
): void {
  for (const { device, onDevice } of groupByDevice(states).values()) {
    const outage = outages.get(device.id);
    if (outage?.open) absorbIntoOutage(outage, onDevice, nowMs);
  }
}

function planDeviceBack(
  outage: DeviceOutage,
  onDevice: WatchdogState[],
  timings: AlertTimings,
  nowMs: number,
): Alert | null {
  const stillDown = onDevice.filter((state) => state.coveredByDevice);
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
      outage.open = false;
      // The message named them as still down, so each now gets its own recovery.
      for (const state of stillDown) state.coveredByDevice = false;
    },
  };
}

function planDeviceDown(
  device: WatchdogDevice,
  onDevice: WatchdogState[],
  members: WatchdogState[],
  outages: Map<string, DeviceOutage>,
): Alert {
  const watched = onDevice.filter((state) => state.status !== "pending");
  return {
    line: deviceDownLine(device.name, members, watched.length),
    delivered: (nowMs) => {
      outages.set(device.id, {
        ...device,
        open: true,
        sinceMs: Math.min(
          ...members.map((state) => state.noticedDownAtMs ?? nowMs),
        ),
        calmSinceMs: null,
        lastAlertAtMs: nowMs,
      });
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

/** Every message due now: devices first, then the targets no device speaks for. */
export function planAlerts(
  states: WatchdogState[],
  outages: Map<string, DeviceOutage>,
  timings: AlertTimings,
  nowMs: number,
): Alert[] {
  const alerts: Alert[] = [];
  const spokenFor = new Set<WatchdogState>();

  for (const { device, onDevice } of groupByDevice(states).values()) {
    const outage = outages.get(device.id);
    if (outage?.open) {
      const back = planDeviceBack(outage, onDevice, timings, nowMs);
      if (back) alerts.push(back);
      continue;
    }

    const inCooldown =
      outage !== undefined &&
      nowMs - outage.lastAlertAtMs < timings.alertCooldownMs;
    const members = deviceOutageMembers(onDevice, timings, nowMs);
    if (!members || inCooldown) continue;
    alerts.push(planDeviceDown(device, onDevice, members, outages));
    for (const state of members) spokenFor.add(state);
  }

  for (const state of states) {
    if (spokenFor.has(state)) continue;
    const alert = planTarget(state, timings, nowMs);
    if (alert) alerts.push(alert);
  }
  return alerts;
}

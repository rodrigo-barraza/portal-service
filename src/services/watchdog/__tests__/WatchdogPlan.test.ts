import { describe, expect, it } from "vitest";
import {
  deviceOutageMembers,
  planAlerts,
  updateOutages,
} from "../WatchdogPlan.ts";
import {
  newState,
  observeDown,
  observeUp,
  type WatchdogState,
} from "../WatchdogState.ts";

const MINUTE = 60_000;
const NOW = 1_000_000_000;
const TIMINGS = {
  pushGraceMs: 4 * MINUTE,
  confirmDownMs: 90_000,
  alertCooldownMs: 10 * MINUTE,
  deviceOutageWindowMs: 10 * MINUTE,
  deviceHoldMs: 90_000,
  reportSettleMs: 10_000,
  deviceCalmMs: 5 * MINUTE,
};
const NAS = { id: "synology", name: "Synology NAS" };

function onNas(id: string, noticedDownAtMs: number | null): WatchdogState {
  const state = newState({
    id,
    name: id,
    kind: "service",
    mode: "pull",
    device: NAS,
  });
  if (noticedDownAtMs === null) observeUp(state, NOW);
  else observeDown(state, noticedDownAtMs, "It doesn't answer in time");
  return state;
}

function ids(states: WatchdogState[] | null) {
  return states?.map((state) => state.id) ?? null;
}

describe("deviceOutageMembers", () => {
  const justNow = NOW - 2 * MINUTE;

  it("needs more than half of the device", () => {
    const half = [
      onNas("a", justNow),
      onNas("b", justNow),
      onNas("c", null),
      onNas("d", null),
    ];
    expect(deviceOutageMembers(half, TIMINGS, NOW)).toBeNull();
    expect(
      ids(deviceOutageMembers([...half, onNas("e", justNow)], TIMINGS, NOW)),
    ).toEqual(["a", "b", "e"]);
  });

  it("leaves out what was already down before", () => {
    const lasting = [
      onNas("a", NOW - 60 * MINUTE),
      onNas("b", NOW - 90 * MINUTE),
      onNas("c", justNow),
    ];
    expect(deviceOutageMembers(lasting, TIMINGS, NOW)).toBeNull();
  });

  it("waits for the confirmation, like a single alert", () => {
    const blip = [onNas("a", NOW - 30_000), onNas("b", NOW - 30_000)];
    expect(deviceOutageMembers(blip, TIMINGS, NOW)).toBeNull();
  });

  it("does not blame the device for its only target", () => {
    expect(deviceOutageMembers([onNas("a", justNow)], TIMINGS, NOW)).toBeNull();
  });
});

describe("planAlerts", () => {
  it("changes no state until an alert was delivered", () => {
    const states = [onNas("a", NOW - 2 * MINUTE), onNas("b", null)];
    const outages = new Map();
    const before = structuredClone(states);
    const [alert] = planAlerts(states, outages, TIMINGS, NOW);
    expect(states).toEqual(before);
    alert.delivered(NOW);
    expect(states[0].alertedDown).toBe(true);
    expect(planAlerts(states, outages, TIMINGS, NOW)).toEqual([]);
  });

  it("speaks for the rest of the device's trouble with its message alone", () => {
    const states = [
      onNas("a", NOW - 2 * MINUTE),
      onNas("b", NOW - 2 * MINUTE),
      onNas("c", NOW - 2 * MINUTE),
    ];
    const outages = new Map();
    updateOutages(states, outages, TIMINGS, NOW);
    const alerts = planAlerts(states, outages, TIMINGS, NOW);
    expect(alerts).toHaveLength(1);
    expect(alerts[0].line).toContain("3 of the 3");
  });
});

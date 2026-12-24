// ─── WatchdogService state-machine tests ────────────────────
// Exercises the dead-man's-switch + alerting logic with injected deps —
// no Express, registries, Mongo or webhooks. Scenarios mirror the
// production failure modes: heartbeat silence, explicit /fail reports,
// sustained pull failures, blips that must NOT page, and flap cooldown.
// Refusals and restarts are in WatchdogDelivery.test.ts, whole machines in
// WatchdogDevices.test.ts.

import { describe, it, expect, beforeEach } from "vitest";
import WatchdogService from "../WatchdogService.ts";
import {
  MINUTE,
  NAS,
  setup,
  T0,
  target,
  type PullTarget,
} from "./watchdogHarness.ts";

beforeEach(() => {
  WatchdogService._resetForTests();
});

describe("push heartbeats", () => {
  const PUSH = {
    pushTargets: [{ id: "lupos-bot", name: "Lupos Bot", device: NAS }],
  };

  it("rejects heartbeats from unregistered projects", () => {
    setup(PUSH);
    expect(
      WatchdogService.recordHeartbeat("unknown-service", { nowMs: T0 }),
    ).toBe(false);
    expect(WatchdogService.recordHeartbeat("lupos-bot", { nowMs: T0 })).toBe(
      true,
    );
  });

  it("never alerts for a push target that has not heartbeated yet", async () => {
    const { alerts } = setup(PUSH);
    await WatchdogService.evaluate(T0);
    await WatchdogService.evaluate(T0 + 60 * MINUTE);
    expect(alerts).toEqual([]);
    expect(WatchdogService.getState("lupos-bot")?.status).toBe("pending");
  });

  it("alerts once when heartbeats go silent past the grace window, then recovers", async () => {
    const { alerts } = setup(PUSH);
    WatchdogService.recordHeartbeat("lupos-bot", { nowMs: T0 });
    await WatchdogService.settled();
    expect(WatchdogService.getState("lupos-bot")?.status).toBe("up");

    // Within grace — quiet
    await WatchdogService.evaluate(T0 + 3 * MINUTE);
    expect(alerts).toEqual([]);

    // Past grace — one down alert, not repeated
    await WatchdogService.evaluate(T0 + 5 * MINUTE);
    await WatchdogService.evaluate(T0 + 5.5 * MINUTE);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toContain("Lupos Bot");
    expect(alerts[0]).toContain("DOWN");
    expect(alerts[0]).toContain("no heartbeat");

    // Heartbeat returns — one recovery alert
    WatchdogService.recordHeartbeat("lupos-bot", { nowMs: T0 + 20 * MINUTE });
    await WatchdogService.settled();
    expect(alerts).toHaveLength(2);
    expect(alerts[1]).toContain("recovered");
    expect(WatchdogService.getState("lupos-bot")?.status).toBe("up");
  });

  it("alerts immediately on an explicit /fail report with its reason", async () => {
    const { alerts } = setup(PUSH);
    WatchdogService.recordHeartbeat("lupos-bot", { nowMs: T0 });
    WatchdogService.recordHeartbeat("lupos-bot", {
      failed: true,
      reason: "reply queue wedged: no progress for 320s",
      nowMs: T0 + MINUTE,
    });
    await WatchdogService.settled();
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toContain("reply queue wedged");

    // Repeated /fail pings while wedged do not re-page
    WatchdogService.recordHeartbeat("lupos-bot", {
      failed: true,
      reason: "reply queue wedged: no progress for 380s",
      nowMs: T0 + 2 * MINUTE,
    });
    await WatchdogService.settled();
    expect(alerts).toHaveLength(1);

    // Success ping clears it
    WatchdogService.recordHeartbeat("lupos-bot", { nowMs: T0 + 3 * MINUTE });
    await WatchdogService.settled();
    expect(alerts).toHaveLength(2);
    expect(alerts[1]).toContain("recovered");
  });
});

describe("pull targets", () => {
  it("stays pending for never-checked targets", async () => {
    const { alerts } = setup({
      pullTargets: [
        {
          id: "notes-service",
          name: "Notes",
          kind: "service",
          device: null,
          healthy: null,
          reason: null,
        },
      ],
    });
    await WatchdogService.evaluate(T0);
    expect(alerts).toEqual([]);
    expect(WatchdogService.getState("notes-service")?.status).toBe("pending");
  });

  it("does not page on a blip shorter than the confirmation window", async () => {
    const { alerts, pullTargets } = setup({
      pullTargets: [
        {
          id: "notes-service",
          name: "Notes",
          kind: "service",
          device: null,
          healthy: true,
          reason: null,
        },
      ],
    });
    await WatchdogService.evaluate(T0);

    pullTargets[0].healthy = false;
    pullTargets[0].reason = "HTTP 502";
    await WatchdogService.evaluate(T0 + MINUTE); // unhealthy observed
    expect(alerts).toEqual([]);

    pullTargets[0].healthy = true; // recovered before confirmation
    await WatchdogService.evaluate(T0 + 1.5 * MINUTE);
    expect(alerts).toEqual([]); // silent recovery — never paged
  });

  it("pages after sustained unhealthiness and sends one recovery", async () => {
    const { alerts, pullTargets } = setup({
      pullTargets: [
        {
          id: "notes-service",
          name: "Notes",
          kind: "service",
          device: null,
          healthy: false,
          reason: "HTTP 502",
        },
      ],
    });
    await WatchdogService.evaluate(T0); // first observation — starts the clock
    await WatchdogService.evaluate(T0 + 2 * MINUTE); // past 90s confirmation
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toContain("Notes");
    expect(alerts[0]).toContain("HTTP 502");

    pullTargets[0].healthy = true;
    await WatchdogService.evaluate(T0 + 10 * MINUTE);
    expect(alerts).toHaveLength(2);
    expect(alerts[1]).toContain("recovered");
  });

  it("suppresses a repeat down alert inside the cooldown window", async () => {
    const { alerts, pullTargets } = setup({
      pullTargets: [
        {
          id: "notes-service",
          name: "Notes",
          kind: "service",
          device: null,
          healthy: false,
          reason: "HTTP 502",
        },
      ],
    });
    await WatchdogService.evaluate(T0);
    await WatchdogService.evaluate(T0 + 2 * MINUTE); // down alert #1
    pullTargets[0].healthy = true;
    await WatchdogService.evaluate(T0 + 3 * MINUTE); // recovery
    expect(alerts).toHaveLength(2);

    // Flaps down again within the 10-minute cooldown — suppressed
    pullTargets[0].healthy = false;
    await WatchdogService.evaluate(T0 + 4 * MINUTE);
    await WatchdogService.evaluate(T0 + 6 * MINUTE);
    expect(alerts).toHaveLength(2);

    // Still down once the cooldown expires — the page fires late, not never
    await WatchdogService.evaluate(T0 + 13 * MINUTE);
    expect(alerts).toHaveLength(3);
    expect(alerts[2]).toContain("DOWN");
  });

  it("tracks infrastructure targets under the infra: prefix", async () => {
    const { alerts } = setup({
      pullTargets: [
        {
          id: "infra:mongodb",
          name: "MongoDB",
          kind: "infrastructure",
          device: null,
          healthy: false,
          reason: "connect ECONNREFUSED",
        },
      ],
    });
    await WatchdogService.evaluate(T0);
    await WatchdogService.evaluate(T0 + 2 * MINUTE);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toContain("MongoDB");
    expect(WatchdogService.getState("infra:mongodb")?.status).toBe("down");
  });
});

describe("host-wide outages", () => {
  it("sends one message for every target that went down in the same pass", async () => {
    const pullTargets: PullTarget[] = Array.from(
      { length: 30 },
      (_, index) => ({
        id: `service-${index}`,
        name: `Service ${index}`,
        kind: "service" as const,
        device: null,
        healthy: false,
        reason: "Timeout",
      }),
    );
    const { alerts } = setup({ pullTargets });

    await WatchdogService.evaluate(T0);
    await WatchdogService.evaluate(T0 + 2 * MINUTE);

    // One webhook post, not thirty (Discord allows 5 per 2 seconds)
    expect(alerts).toHaveLength(1);
    for (const target of pullTargets) {
      expect(alerts[0]).toContain(`**${target.name}**`);
    }

    for (const target of pullTargets) target.healthy = true;
    await WatchdogService.evaluate(T0 + 5 * MINUTE);
    expect(alerts).toHaveLength(2);
    expect(alerts[1].split("\n")).toHaveLength(30);
  });
});

describe("registry changes", () => {
  it("forgets targets that left the registry", async () => {
    const pullTargets: PullTarget[] = [
      {
        id: "old-service",
        name: "Old",
        kind: "service",
        device: null,
        healthy: false,
        reason: "HTTP 502",
      },
    ];
    setup({ pullTargets });
    await WatchdogService.evaluate(T0);
    expect(WatchdogService.getState("old-service")?.status).toBe("down");

    pullTargets.length = 0;
    await WatchdogService.evaluate(T0 + MINUTE);
    expect(WatchdogService.getState("old-service")).toBeNull();
    expect(WatchdogService.getStates()).toEqual([]);
  });
});

describe("since when it is down", () => {
  it("takes the container's own word, and still waits out the confirmation", async () => {
    const { alerts, pullTargets } = setup({
      pullTargets: [
        target("qbittorrent", false, { downSinceMs: T0 - 3 * 86_400_000 }),
      ],
    });
    await WatchdogService.evaluate(T0);
    expect(alerts).toEqual([]);
    await WatchdogService.evaluate(T0 + 2 * MINUTE);
    expect(alerts).toHaveLength(1);
    pullTargets[0].healthy = true;
    await WatchdogService.evaluate(T0 + 3 * MINUTE);
    expect(alerts[1]).toContain("recovered after 3d");
  });
});

describe("without a current observation", () => {
  it("does not page for the address a target had before", async () => {
    const { alerts, pullTargets } = setup({
      pullTargets: [target("notes-service", false)],
    });
    await WatchdogService.evaluate(T0);
    pullTargets[0].healthy = null;
    await WatchdogService.evaluate(T0 + MINUTE);
    await WatchdogService.evaluate(T0 + 5 * MINUTE);
    expect(alerts).toEqual([]);

    // The new address fails too: confirmed anew, from its own first failure
    pullTargets[0].healthy = false;
    await WatchdogService.evaluate(T0 + 6 * MINUTE);
    expect(alerts).toEqual([]);
    await WatchdogService.evaluate(T0 + 8 * MINUTE);
    expect(alerts).toHaveLength(1);
  });

  it("neither forgets an outage it told nor calls it over", async () => {
    const { alerts, pullTargets } = setup({
      pullTargets: [target("notes-service", false)],
    });
    await WatchdogService.evaluate(T0);
    await WatchdogService.evaluate(T0 + 2 * MINUTE);
    pullTargets[0].healthy = null;
    await WatchdogService.evaluate(T0 + 20 * MINUTE);
    expect(alerts).toHaveLength(1);
    pullTargets[0].healthy = true;
    await WatchdogService.evaluate(T0 + 30 * MINUTE);
    expect(alerts[1]).toBe("🟢 **notes-service** recovered after 30m");
  });
});

describe("a change of mode", () => {
  it("does not hold a pull failure against a pusher that never beat", async () => {
    const pushTargets = [{ id: "notes-service", name: "Notes", device: null }];
    const { alerts, pullTargets } = setup({
      pullTargets: [target("notes-service", false)],
    });
    await WatchdogService.evaluate(T0);

    pullTargets.length = 0;
    WatchdogService.deps.getPushTargetIds = () => pushTargets;
    await WatchdogService.evaluate(T0 + MINUTE);
    await WatchdogService.evaluate(T0 + 60 * MINUTE);
    expect(alerts).toEqual([]);
    expect(WatchdogService.getState("notes-service")).toMatchObject({
      mode: "push",
      status: "pending",
    });
  });

  it("still tells the recovery of an outage it had told", async () => {
    const { alerts, pullTargets } = setup({
      pullTargets: [target("notes-service", false)],
    });
    await WatchdogService.evaluate(T0);
    await WatchdogService.evaluate(T0 + 2 * MINUTE);

    pullTargets.length = 0;
    WatchdogService.deps.getPushTargetIds = () => [
      { id: "notes-service", name: "Notes", device: null },
    ];
    await WatchdogService.evaluate(T0 + 3 * MINUTE);
    WatchdogService.recordHeartbeat("notes-service", {
      nowMs: T0 + 10 * MINUTE,
    });
    await WatchdogService.settled();
    expect(alerts[1]).toBe("🟢 **Notes** recovered after 10m");
  });
});

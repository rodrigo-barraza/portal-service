// ─── What survives a refusal and a restart ──────────────────
// An alert is given once Discord took it and not before; what was given,
// and since when something is down, outlives the process.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import WatchdogService from "../WatchdogService.ts";
import {
  memoryStore,
  MINUTE,
  NAS,
  restart,
  setup,
  T0,
  target,
} from "./watchdogHarness.ts";

beforeEach(() => {
  WatchdogService._resetForTests();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("a webhook that refuses", () => {
  it("keeps the alert due until it is taken, then says it once", async () => {
    const { alerts, webhook } = setup({
      pullTargets: [target("notes-service", false)],
    });
    webhook.refuses = true;
    await WatchdogService.evaluate(T0);
    await WatchdogService.evaluate(T0 + 2 * MINUTE);
    expect(WatchdogService.getState("notes-service")?.alertedDown).toBe(false);

    webhook.refuses = false;
    await WatchdogService.evaluate(T0 + 3 * MINUTE);
    await WatchdogService.evaluate(T0 + 4 * MINUTE);
    expect(alerts).toHaveLength(1);
    expect(WatchdogService.getState("notes-service")?.alertedDown).toBe(true);
  });

  it("does not lose a recovery either", async () => {
    const { alerts, webhook, pullTargets } = setup({
      pullTargets: [target("notes-service", false)],
    });
    await WatchdogService.evaluate(T0);
    await WatchdogService.evaluate(T0 + 2 * MINUTE);
    webhook.refuses = true;
    pullTargets[0].healthy = true;
    await WatchdogService.evaluate(T0 + 5 * MINUTE);
    webhook.refuses = false;
    await WatchdogService.evaluate(T0 + 30 * MINUTE);
    expect(alerts).toHaveLength(2);
    // The outage's length, not the webhook's
    expect(alerts[1]).toContain("recovered after 5m");
  });

  it("does not page for what recovered while it refused", async () => {
    const { alerts, webhook, pullTargets } = setup({
      pullTargets: [target("notes-service", false)],
    });
    webhook.refuses = true;
    await WatchdogService.evaluate(T0);
    await WatchdogService.evaluate(T0 + 2 * MINUTE);
    pullTargets[0].healthy = true;
    webhook.refuses = false;
    await WatchdogService.evaluate(T0 + 3 * MINUTE);
    expect(alerts).toEqual([]);
  });
});

describe("a restart", () => {
  it("neither repeats an alert nor restarts the outage's clock", async () => {
    const { store } = memoryStore();
    const pullTargets = [target("notes-service", false)];
    const before = setup({ pullTargets, store });
    await WatchdogService.evaluate(T0);
    await WatchdogService.evaluate(T0 + 2 * MINUTE);
    expect(before.alerts).toHaveLength(1);

    const after = restart({ pullTargets, store });
    await WatchdogService.evaluate(T0 + 60 * MINUTE);
    await WatchdogService.evaluate(T0 + 70 * MINUTE);
    expect(after.alerts).toEqual([]);
    expect(WatchdogService.getState("notes-service")?.unhealthySinceMs).toBe(
      T0,
    );

    pullTargets[0].healthy = true;
    await WatchdogService.evaluate(T0 + 120 * MINUTE);
    expect(after.alerts).toEqual(["🟢 **notes-service** recovered after 2h"]);
  });

  it("does not call a pusher silent for the time nobody listened, but does after the grace", async () => {
    const { store } = memoryStore();
    const pushTargets = [{ id: "lupos-bot", name: "Lupos Bot", device: NAS }];
    setup({ pushTargets, store });
    WatchdogService.recordHeartbeat("lupos-bot", { nowMs: T0 });
    await WatchdogService.evaluate(T0 + MINUTE);

    const { alerts } = restart({ pushTargets, store });
    await WatchdogService.evaluate(T0 + 60 * MINUTE);
    expect(alerts).toEqual([]);
    await WatchdogService.evaluate(T0 + 65 * MINUTE);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toContain("no heartbeat");
  });

  it("alerts without the store when it can't be read, and takes its states over once it can", async () => {
    const { store } = memoryStore();
    const pullTargets = [
      target("old-outage", false),
      target("new-outage", false),
    ];
    setup({ pullTargets: [pullTargets[0]], store });
    await WatchdogService.evaluate(T0);
    await WatchdogService.evaluate(T0 + 2 * MINUTE);

    let isReadable = false;
    const { alerts } = restart({
      pullTargets,
      store: {
        ...store,
        load: async () => {
          if (!isReadable) throw new Error("MongoDB not connected");
          return store.load();
        },
      },
    });
    await WatchdogService.evaluate(T0 + 30 * MINUTE);
    isReadable = true;
    await WatchdogService.evaluate(T0 + 32 * MINUTE);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toContain("new-outage");
    expect(alerts[0]).not.toContain("old-outage");
  });

  it("goes on alerting when the store never answers", async () => {
    const refuse = async () => {
      throw new Error("MongoDB not connected");
    };
    const { alerts } = setup({
      pullTargets: [target("notes-service", false)],
      store: { load: refuse, save: refuse },
    });
    await WatchdogService.evaluate(T0);
    await WatchdogService.evaluate(T0 + 2 * MINUTE);
    expect(alerts).toHaveLength(1);
  });

  it("forgets nothing while the registry isn't loaded yet", async () => {
    const { store, documents } = memoryStore();
    setup({ pullTargets: [target("notes-service", false)], store });
    await WatchdogService.evaluate(T0);
    restart({ store });
    WatchdogService.deps.isRegistryLoaded = () => false;
    await WatchdogService.evaluate(T0 + MINUTE);
    expect(documents.has("target:notes-service")).toBe(true);
  });

  it("writes only what changed", async () => {
    const { store } = memoryStore();
    let writes = 0;
    const { pullTargets } = setup({
      pullTargets: [target("notes-service", true), target("a-service", true)],
      store: {
        ...store,
        save: async (changed, removedIds) => {
          writes += changed.length + removedIds.length;
          await store.save(changed, removedIds);
        },
      },
    });
    await WatchdogService.evaluate(T0);
    expect(writes).toBe(2);
    // Asked again, with the same answer
    for (const entry of pullTargets) entry.checkedAtMs = T0 + MINUTE / 2;
    await WatchdogService.evaluate(T0 + MINUTE);
    expect(writes).toBe(2);
  });

  it("waits for the saved states before it answers a /fail with an alert", async () => {
    const { store } = memoryStore();
    const pushTargets = [{ id: "lupos-bot", name: "Lupos Bot", device: NAS }];
    const before = setup({ pushTargets, store });
    WatchdogService.recordHeartbeat("lupos-bot", { failed: true, nowMs: T0 });
    await WatchdogService.settled();
    expect(before.alerts).toHaveLength(1);

    // No pass in between, before the restart or after it
    const after = restart({ pushTargets, store });
    WatchdogService.recordHeartbeat("lupos-bot", {
      failed: true,
      nowMs: T0 + MINUTE,
    });
    WatchdogService.recordHeartbeat("lupos-bot", { nowMs: T0 + 2 * MINUTE });
    await WatchdogService.settled();
    expect(after.alerts).toEqual(["🟢 **Lupos Bot** recovered after 2m"]);
  });

  it("resets a target whose mode changed while it was away", async () => {
    const { store } = memoryStore();
    setup({ pullTargets: [target("notes-service", false)], store });
    await WatchdogService.evaluate(T0);
    const { alerts } = restart({
      pushTargets: [{ id: "notes-service", name: "Notes", device: null }],
      store,
    });
    await WatchdogService.evaluate(T0 + 10 * MINUTE);
    await WatchdogService.evaluate(T0 + 20 * MINUTE);
    expect(alerts).toEqual([]);
  });

  it("does not take a missing first look for a recovery or a new failure", async () => {
    const { store } = memoryStore();
    const pullTargets = [target("notes-service", false)];
    setup({ pullTargets, store });
    await WatchdogService.evaluate(T0);

    const { alerts } = restart({ pullTargets, store });
    pullTargets[0].healthy = null;
    await WatchdogService.evaluate(T0 + 3 * MINUTE);
    expect(alerts).toEqual([]);
    pullTargets[0].healthy = false;
    await WatchdogService.evaluate(T0 + 3.5 * MINUTE);
    expect(alerts).toHaveLength(1);
    expect(WatchdogService.getState("notes-service")?.unhealthySinceMs).toBe(
      T0,
    );
  });
});

describe("a registry that changes between two passes", () => {
  it("tells nothing of what was switched off, also when another's heartbeat comes first", async () => {
    const pushTargets = [
      { id: "lupos-bot", name: "Lupos Bot", device: null },
      { id: "messages", name: "Messages", device: null },
    ];
    const { alerts, pullTargets, webhook } = setup({
      pushTargets,
      pullTargets: [target("notes-service", false)],
    });
    await WatchdogService.evaluate(T0);
    webhook.refuses = true;
    WatchdogService.recordHeartbeat("messages", { failed: true, nowMs: T0 });
    await WatchdogService.evaluate(T0 + 2 * MINUTE);
    webhook.refuses = false;

    pullTargets.length = 0;
    pushTargets.pop();
    WatchdogService.recordHeartbeat("lupos-bot", {
      nowMs: T0 + 2 * MINUTE + 1000,
    });
    await WatchdogService.settled();
    expect(alerts).toEqual([]);
    expect(WatchdogService.getStates().map(({ id }) => id)).toEqual([
      "lupos-bot",
    ]);
  });
});

describe("a registry that changes while a post is on its way", () => {
  const NINE = Date.UTC(2025, 11, 23, 17, 0, 30);
  const DAY = 86_400_000;
  const SIZE = 40;

  /** A device's worth of long lines, for more than one post. */
  const fleet = (downSinceMs?: number) =>
    Array.from({ length: SIZE }, (_, index) =>
      target(`service-${index}`, false, {
        downSinceMs,
        reason: `It answers with an error (HTTP 502) ${"and more ".repeat(5)}`,
      }),
    );

  /** Within the first post the webhook takes, the last is switched off and the one before it recovers. */
  function changeInFirstPost(pullTargets: ReturnType<typeof fleet>) {
    const { sendAlert } = WatchdogService.deps;
    let isChanged = false;
    WatchdogService.deps.sendAlert = async (message) => {
      await sendAlert(message);
      if (isChanged) return;
      isChanged = true;
      pullTargets.pop();
      pullTargets.at(-1)!.healthy = true;
    };
  }

  function expectToldOfTheRest(alerts: string[]) {
    expect(alerts.length).toBeGreaterThan(1);
    const told = alerts.join("\n").match(/\*\*service-\d+\*\*/g)!;
    expect(told).toHaveLength(SIZE - 2);
    expect(new Set(told).size).toBe(SIZE - 2);
    expect(told).not.toContain(`**service-${SIZE - 1}**`);
    expect(told).not.toContain(`**service-${SIZE - 2}**`);
  }

  it("tells in the next post of alerts only what still holds", async () => {
    const { alerts, pullTargets } = setup({ pullTargets: fleet() });
    await WatchdogService.evaluate(T0);
    changeInFirstPost(pullTargets);
    await WatchdogService.evaluate(T0 + 2 * MINUTE);
    expectToldOfTheRest(alerts);
  });

  it("tells in the next post of the daily report only what still holds", async () => {
    const { alerts, pullTargets } = setup({
      pullTargets: fleet(NINE - 9 * DAY),
    });
    await WatchdogService.evaluate(NINE - DAY);
    await WatchdogService.evaluate(NINE - DAY + 2 * MINUTE);
    alerts.length = 0;
    changeInFirstPost(pullTargets);
    await WatchdogService.evaluate(NINE);
    // The one that recovered says so with the next pass, not in the report
    expectToldOfTheRest(alerts);
    expect(alerts.every((post) => post.startsWith("**Still down**"))).toBe(
      true,
    );
  });

  describe("with a heartbeat that comes in meanwhile", () => {
    const pushTargets = Array.from({ length: SIZE }, (_, index) => ({
      id: `bot-${index}`,
      name: `bot-${index}`,
      device: null,
    }));
    const last = pushTargets[SIZE - 1].id;

    /** Every pusher reports a failure; within the next post taken, the last one is well again. */
    function failAll(alerts: string[], atMs: number) {
      for (const { id } of pushTargets)
        WatchdogService.recordHeartbeat(id, {
          failed: true,
          reason: "wedged ".repeat(12),
          nowMs: atMs,
        });
      const { sendAlert } = WatchdogService.deps;
      return (beatsAtMs: number) => {
        alerts.length = 0;
        WatchdogService.deps.sendAlert = async (message) => {
          await sendAlert(message);
          if (alerts.length === 1)
            WatchdogService.recordHeartbeat(last, { nowMs: beatsAtMs });
        };
      };
    }

    it("neither tells of a failure that ended nor of its recovery", async () => {
      const { alerts, webhook } = setup({ pushTargets });
      webhook.refuses = true;
      const beatInNextPost = failAll(alerts, T0);
      await WatchdogService.settled();
      webhook.refuses = false;
      beatInNextPost(T0 + MINUTE + 1000);
      await WatchdogService.evaluate(T0 + MINUTE);
      await WatchdogService.settled();
      await WatchdogService.evaluate(T0 + 2 * MINUTE);
      expect(alerts.length).toBeGreaterThan(1);
      expect(alerts.join("\n").match(/🔴/g)).toHaveLength(SIZE - 1);
      expect(alerts.join("\n")).not.toContain(`**${last}**`);
    });

    it("leaves it out of the rest of the daily report, and tells its recovery once", async () => {
      const { alerts } = setup({ pushTargets });
      const beatInNextPost = failAll(alerts, NINE - 2 * DAY);
      await WatchdogService.settled();
      // All but the last have been down a little longer, so it is listed last
      for (const { id } of pushTargets.slice(0, -1))
        WatchdogService.getState(id)!.unhealthySinceMs! -= DAY;
      for (const { id } of pushTargets)
        WatchdogService.getState(id)!.lastHeartbeatAtMs = NINE;
      beatInNextPost(NINE + 1000);
      await WatchdogService.evaluate(NINE);
      await WatchdogService.settled();
      const report = alerts.filter((post) => post.startsWith("**Still down**"));
      expect(report.length).toBeGreaterThan(1);
      expect(report.join("\n")).not.toContain(`**${last}**`);
      expect(alerts.filter((post) => post.includes(`**${last}**`))).toEqual([
        `🟢 **${last}** recovered after 2d`,
      ]);
    });
  });

  it("writes the daily report from what holds once the alerts are out", async () => {
    const { alerts, pullTargets } = setup({
      pullTargets: [
        target("qbittorrent", false, { downSinceMs: NINE - 9 * DAY }),
        target("notes-service", false, { downSinceMs: NINE - 9 * DAY }),
      ],
    });
    await WatchdogService.evaluate(NINE - 2 * MINUTE);
    changeInFirstPost(pullTargets);
    await WatchdogService.evaluate(NINE);
    expect(alerts).toEqual([
      expect.stringContaining("is DOWN"),
      "🟢 **qbittorrent** recovered after 9d",
    ]);
  });
});

describe("one thing after the other", () => {
  it("does not start a heartbeat while a pass is still sending", async () => {
    const pushTargets = [{ id: "lupos-bot", name: "Lupos Bot", device: null }];
    setup({ pushTargets, pullTargets: [target("notes-service", false)] });
    let sending = 0;
    let atOnce = 0;
    const sent: string[] = [];
    WatchdogService.deps.sendAlert = async (message) => {
      sending++;
      atOnce = Math.max(atOnce, sending);
      if (sent.length === 0)
        WatchdogService.recordHeartbeat("lupos-bot", {
          failed: true,
          nowMs: T0 + 2 * MINUTE,
        });
      await new Promise((resolve) => setImmediate(resolve));
      sent.push(message);
      sending--;
    };
    await WatchdogService.evaluate(T0);
    await WatchdogService.evaluate(T0 + 2 * MINUTE);
    await WatchdogService.settled();
    expect(atOnce).toBe(1);
    expect(sent).toHaveLength(2);
    expect(sent.join().match(/notes-service/g)).toHaveLength(1);
  });
});

describe("shutdown", () => {
  it("finishes what is under way and saves what an earlier save could not", async () => {
    const { store, documents } = memoryStore();
    let isWritable = false;
    const pushTargets = [{ id: "lupos-bot", name: "Lupos Bot", device: NAS }];
    const before = setup({
      pushTargets,
      store: {
        ...store,
        save: async (changed, removedIds) => {
          if (!isWritable) throw new Error("not primary");
          await store.save(changed, removedIds);
        },
      },
    });
    WatchdogService.recordHeartbeat("lupos-bot", { failed: true, nowMs: T0 });
    await WatchdogService.settled();
    expect(documents.size).toBe(0);

    isWritable = true;
    WatchdogService.recordHeartbeat("lupos-bot", {
      failed: true,
      nowMs: T0 + MINUTE,
    });
    await WatchdogService.shutdown();
    expect(before.alerts).toHaveLength(1);

    const after = restart({ pushTargets, store });
    WatchdogService.recordHeartbeat("lupos-bot", {
      failed: true,
      nowMs: T0 + 2 * MINUTE,
    });
    await WatchdogService.settled();
    expect(after.alerts).toEqual([]);
  });

  it("does not wait for a webhook that never answers", async () => {
    vi.useFakeTimers();
    const { store, documents } = memoryStore();
    setup({ pullTargets: [target("notes-service", false)], store });
    await WatchdogService.evaluate(T0);
    documents.clear();
    WatchdogService.deps.sendAlert = () => new Promise(() => {});
    void WatchdogService.evaluate(T0 + 2 * MINUTE);
    const stopped = WatchdogService.shutdown();
    await vi.advanceTimersByTimeAsync(3_000);
    await stopped;
    // Not told, so due again next start
    expect(WatchdogService.getState("notes-service")?.alertedDown).toBe(false);
  });
});

describe("the daily message", () => {
  // Half a minute past nine in Vancouver, on a winter day
  const NINE = Date.UTC(2025, 11, 23, 17, 0, 30);
  const DAY = 86_400_000;

  it("lists what has been down for over a day, once a day, also after a refusal", async () => {
    const { alerts, webhook } = setup({
      pullTargets: [target("qbittorrent", false), target("notes", true)],
    });
    await WatchdogService.evaluate(NINE - 2 * DAY);
    await WatchdogService.evaluate(NINE - 2 * DAY + 2 * MINUTE);
    alerts.length = 0;

    webhook.refuses = true;
    await WatchdogService.evaluate(NINE);
    webhook.refuses = false;
    await WatchdogService.evaluate(NINE + MINUTE);
    await WatchdogService.evaluate(NINE + 2 * MINUTE);
    expect(alerts).toEqual([
      "**Still down** after more than a day:\n• **qbittorrent** for 2d — It refuses connections",
    ]);

    await WatchdogService.evaluate(NINE + DAY);
    expect(alerts).toHaveLength(2);
  });

  it("is not sent when nothing is", async () => {
    const { alerts } = setup({ pullTargets: [target("notes", true)] });
    await WatchdogService.evaluate(NINE);
    expect(alerts).toEqual([]);
  });

  it("is not repeated by a restart", async () => {
    const { store } = memoryStore();
    const pullTargets = [
      target("qbittorrent", false, { downSinceMs: NINE - 5 * DAY }),
    ];
    const before = setup({ pullTargets, store });
    await WatchdogService.evaluate(NINE);
    expect(before.alerts).toHaveLength(1);
    const after = restart({ pullTargets, store });
    await WatchdogService.evaluate(NINE + MINUTE);
    expect(after.alerts.join()).not.toContain("Still down");
  });

  it("goes on where the webhook refused, with what still holds then", async () => {
    const pullTargets = Array.from({ length: 40 }, (_, index) =>
      target(`service-${index}`, false, {
        downSinceMs: NINE - (index + 2) * DAY,
        reason: "It answers with an error (HTTP 502)",
      }),
    );
    const { store } = memoryStore();
    const { alerts } = setup({ pullTargets, store });
    await WatchdogService.evaluate(NINE - DAY);
    await WatchdogService.evaluate(NINE - DAY + 3 * MINUTE);
    alerts.length = 0;

    const accept = WatchdogService.deps.sendAlert;
    let taken = 0;
    WatchdogService.deps.sendAlert = async (message) => {
      if (taken === 1) throw new Error("webhook HTTP 429");
      await accept(message);
      taken++;
    };
    await WatchdogService.evaluate(NINE);
    expect(alerts).toHaveLength(1);
    // The longest outages were told; these two are among what is left
    expect(alerts[0]).toContain("**service-39**");
    expect(alerts[0]).not.toMatch(/\*\*service-[01]\*\*/);

    // Service 0 is switched off, service 1 recovers, and one restart
    const left = pullTargets.slice(1);
    const after = restart({ pullTargets: left, store });
    for (const entry of left) entry.healthy = null;
    await WatchdogService.evaluate(NINE + MINUTE);
    expect(after.alerts).toEqual([]);
    for (const entry of left) entry.healthy = entry.id === "service-1";
    await WatchdogService.evaluate(NINE + 2 * MINUTE);
    await WatchdogService.evaluate(NINE + 3 * MINUTE);
    const report = [...alerts, ...after.alerts].join("\n").split("\n");
    const told = report.filter((line) => line.startsWith("•"));
    expect(told).toHaveLength(38);
    expect(new Set(told).size).toBe(38);
    expect(told.join()).not.toMatch(/\*\*service-[01]\*\*/);
  });

  it("does not settle the day before everything was looked at", async () => {
    const { store } = memoryStore();
    const pullTargets = [
      target("qbittorrent", false, { downSinceMs: NINE - 5 * DAY }),
      target("ambiguous", true),
    ];
    setup({ pullTargets, store });
    await WatchdogService.evaluate(NINE - DAY);
    await WatchdogService.evaluate(NINE - DAY + 2 * MINUTE);

    const { alerts } = restart({ pullTargets, store });
    for (const entry of pullTargets) entry.healthy = null;
    await WatchdogService.evaluate(NINE);
    expect(alerts).toEqual([]);
    pullTargets[0].healthy = false;
    await WatchdogService.evaluate(NINE + MINUTE);
    expect(alerts).toEqual([]);
    // One that never gets a reading does not cost the others their report
    await WatchdogService.evaluate(NINE + 10 * MINUTE);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toContain("**qbittorrent** for 5d");
    expect(alerts[0]).not.toContain("ambiguous");
  });
});

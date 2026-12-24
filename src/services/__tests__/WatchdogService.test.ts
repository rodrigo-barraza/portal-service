// ─── WatchdogService state-machine tests ────────────────────
// Exercises the dead-man's-switch + alerting logic with injected deps —
// no Express, registries, Mongo or webhooks. Scenarios mirror the
// production failure modes: heartbeat silence, explicit /fail reports,
// sustained pull failures, blips that must NOT page, flap cooldown, a
// webhook that refuses, a restart, and a whole machine failing at once.

import { describe, it, expect, beforeEach } from "vitest";
import WatchdogService, {
  type ObservedTarget,
  type PushTarget,
} from "../WatchdogService.ts";
import type {
  WatchdogRecord,
  WatchdogStore,
} from "../watchdog/WatchdogStore.ts";

const MINUTE = 60_000;
const T0 = 1_000_000_000;

type PullTarget = ObservedTarget;

const NAS = { id: "synology", name: "Synology NAS" };

/** A store that keeps records in memory, as JSON like a database would. */
function memoryStore() {
  const documents = new Map<string, string>();
  const store: WatchdogStore = {
    load: async () =>
      [...documents.values()].map((text) => JSON.parse(text) as WatchdogRecord),
    save: async (changed, removedIds) => {
      for (const record of changed)
        documents.set(record._id, JSON.stringify(record));
      for (const id of removedIds) documents.delete(id);
    },
  };
  return { documents, store };
}

function setup(
  options: {
    pushTargets?: PushTarget[];
    pullTargets?: PullTarget[];
    store?: WatchdogStore;
  } = {},
) {
  const alerts: string[] = [];
  const webhook = { refuses: false };
  const pullTargets: PullTarget[] = options.pullTargets ?? [];
  WatchdogService.deps = {
    isRegistryLoaded: () => true,
    getPullTargets: () => pullTargets,
    getPushTargetIds: () => options.pushTargets ?? [],
    sendAlert: async (message: string) => {
      if (webhook.refuses) throw new Error("webhook HTTP 429");
      alerts.push(message);
    },
    store: options.store ?? memoryStore().store,
    pushGraceMs: 4 * MINUTE,
    confirmDownMs: 90_000,
    alertCooldownMs: 10 * MINUTE,
    deviceOutageWindowMs: 10 * MINUTE,
    deviceCalmMs: 5 * MINUTE,
  };
  return { alerts, pullTargets, webhook };
}

function target(
  id: string,
  healthy: boolean | null,
  extra: Partial<PullTarget> = {},
): PullTarget {
  return {
    id,
    name: id,
    kind: "service",
    device: null,
    healthy,
    reason: healthy === false ? "It refuses connections" : null,
    ...extra,
  };
}

/** What a restart does: this process forgets, the store does not. */
function restart(options: Parameters<typeof setup>[0]) {
  WatchdogService._resetForTests();
  return setup(options);
}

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
    setup({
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
    await WatchdogService.evaluate(T0 + MINUTE);
    expect(writes).toBe(2);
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

describe("a device failing at once", () => {
  function fleet(size: number, healthy: boolean): PullTarget[] {
    return Array.from({ length: size }, (_, index) =>
      target(`service-${index}`, healthy, { device: NAS }),
    );
  }

  it("says it in one message naming the device, and once more when it is back", async () => {
    const { alerts, pullTargets } = setup({ pullTargets: fleet(20, true) });
    await WatchdogService.evaluate(T0);
    for (const entry of pullTargets) entry.healthy = false;
    await WatchdogService.evaluate(T0 + MINUTE);
    await WatchdogService.evaluate(T0 + 3 * MINUTE);
    await WatchdogService.evaluate(T0 + 4 * MINUTE);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toContain("**Synology NAS**");
    expect(alerts[0]).toContain("20 of the 20");
    expect(alerts[0].split("\n")).toHaveLength(1);

    for (const entry of pullTargets) entry.healthy = true;
    await WatchdogService.evaluate(T0 + 13 * MINUTE);
    await WatchdogService.evaluate(T0 + 14 * MINUTE);
    expect(alerts).toHaveLength(2);
    expect(alerts[1]).toBe("🟢 **Synology NAS** is back after 12m");
  });

  it("covers what fails a round later, waits for stragglers, and names those that stay down", async () => {
    const { alerts, pullTargets } = setup({ pullTargets: fleet(10, true) });
    await WatchdogService.evaluate(T0);
    for (const entry of pullTargets.slice(0, 8)) entry.healthy = false;
    await WatchdogService.evaluate(T0 + MINUTE);
    await WatchdogService.evaluate(T0 + 3 * MINUTE);
    pullTargets[9].healthy = false;
    await WatchdogService.evaluate(T0 + 4 * MINUTE);
    await WatchdogService.evaluate(T0 + 8 * MINUTE);
    expect(alerts).toHaveLength(1);

    for (const entry of pullTargets.slice(0, 9)) entry.healthy = true;
    await WatchdogService.evaluate(T0 + 9 * MINUTE);
    expect(alerts).toHaveLength(1);
    await WatchdogService.evaluate(T0 + 15 * MINUTE);
    expect(alerts).toHaveLength(2);
    expect(alerts[1]).toContain("Still down: service-9");

    pullTargets[9].healthy = true;
    await WatchdogService.evaluate(T0 + 20 * MINUTE);
    expect(alerts[2]).toContain("**service-9** recovered");
  });

  it("stays quiet across a restart in the middle of it", async () => {
    const { store } = memoryStore();
    const pullTargets = fleet(6, false);
    setup({ pullTargets, store });
    await WatchdogService.evaluate(T0);
    await WatchdogService.evaluate(T0 + 2 * MINUTE);

    const { alerts } = restart({ pullTargets, store });
    await WatchdogService.evaluate(T0 + 20 * MINUTE);
    expect(alerts).toEqual([]);
    expect(WatchdogService.getOpenOutages()).toHaveLength(1);
    for (const entry of pullTargets) entry.healthy = true;
    await WatchdogService.evaluate(T0 + 21 * MINUTE);
    expect(alerts).toEqual(["🟢 **Synology NAS** is back after 21m"]);
  });

  it("tries the device's message again when the webhook refused it", async () => {
    const { alerts, webhook } = setup({ pullTargets: fleet(6, false) });
    webhook.refuses = true;
    await WatchdogService.evaluate(T0);
    await WatchdogService.evaluate(T0 + 2 * MINUTE);
    webhook.refuses = false;
    await WatchdogService.evaluate(T0 + 3 * MINUTE);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toContain("Synology NAS");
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
});

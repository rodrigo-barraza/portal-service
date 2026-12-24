// ─── Watchdog test harness ──────────────────────────────────
// The watchdog with injected deps: no Express, registries, Mongo or webhook.

import WatchdogService from "../WatchdogService.ts";
import type {
  WatchdogRecord,
  WatchdogStore,
} from "../watchdog/WatchdogStore.ts";
import type {
  ObservedTarget,
  PushTarget,
} from "../watchdog/WatchdogTargets.ts";

export const MINUTE = 60_000;
export const T0 = 1_000_000_000;

export type PullTarget = ObservedTarget;

export const NAS = { id: "synology", name: "Synology NAS" };

/** A store that keeps records in memory, as JSON like a database would. */
export function memoryStore() {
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

export function setup(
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
    deviceHoldMs: 90_000,
    reportSettleMs: 10_000,
    deviceCalmMs: 5 * MINUTE,
  };
  return { alerts, pullTargets, webhook };
}

export function target(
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
export function restart(options: Parameters<typeof setup>[0]) {
  WatchdogService._resetForTests();
  return setup(options);
}

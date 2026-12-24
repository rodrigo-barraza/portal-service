// ─── Watchdog Store ─────────────────────────────────────────
// The watchdog's memory across restarts: one small document per target,
// per device outage, and one for the daily message.

import MongoWrapper from "../../wrappers/MongoWrapper.ts";
import { MONGO_DB_NAME } from "../../config.ts";
import { COLLECTIONS } from "../../constants.ts";
import type { DeviceOutage, WatchdogState } from "./WatchdogState.ts";

export type WatchdogRecord =
  | { _id: string; type: "target"; state: WatchdogState }
  | { _id: string; type: "device"; outage: DeviceOutage }
  | { _id: string; type: "daily"; lastDay: string };

export interface WatchdogStore {
  load: () => Promise<WatchdogRecord[]>;
  save: (changed: WatchdogRecord[], removedIds: string[]) => Promise<void>;
}

// The driver waits half a minute for a lost server; alerting must not.
const OPERATION_TIMEOUT_MS = 5_000;

function getCollection() {
  const db = MongoWrapper.getDb(String(MONGO_DB_NAME));
  if (!db) throw new Error("MongoDB not connected");
  return db.collection<WatchdogRecord>(COLLECTIONS.WATCHDOG_STATE);
}

export const mongoWatchdogStore: WatchdogStore = {
  load: async () =>
    getCollection()
      .find({}, { timeoutMS: OPERATION_TIMEOUT_MS })
      .toArray() as Promise<WatchdogRecord[]>,

  save: async (changed, removedIds) => {
    await getCollection().bulkWrite(
      [
        ...changed.map((record) => ({
          replaceOne: {
            filter: { _id: record._id },
            replacement: record,
            upsert: true,
          },
        })),
        ...(removedIds.length > 0
          ? [{ deleteMany: { filter: { _id: { $in: removedIds } } } }]
          : []),
      ],
      { ordered: false, timeoutMS: OPERATION_TIMEOUT_MS },
    );
  },
};

/** The state as records. A heartbeat's time is kept to ten minutes: it is one write a minute otherwise. */
export function toRecords(
  states: Iterable<WatchdogState>,
  outages: Iterable<DeviceOutage>,
  lastDailyDay: string | null,
): WatchdogRecord[] {
  const HEARTBEAT_PRECISION_MS = 10 * 60_000;
  const records: WatchdogRecord[] = [];
  for (const state of states) {
    records.push({
      _id: `target:${state.id}`,
      type: "target",
      state: {
        ...state,
        listeningSinceMs: null,
        lastHeartbeatAtMs:
          state.lastHeartbeatAtMs === null
            ? null
            : Math.floor(state.lastHeartbeatAtMs / HEARTBEAT_PRECISION_MS) *
              HEARTBEAT_PRECISION_MS,
      },
    });
  }
  for (const outage of outages)
    records.push({ _id: `device:${outage.id}`, type: "device", outage });
  if (lastDailyDay)
    records.push({
      _id: "daily-message",
      type: "daily",
      lastDay: lastDailyDay,
    });
  return records;
}

// ─── Record Store ───────────────────────────────────────────
// A small collection kept in memory and mirrored in Mongo: read whole
// once, written as records change. Without Mongo it only forgets at a
// restart.

import { getErrorMessage } from "@rodrigo-barraza/utilities-library";
import { MONGO_DB_NAME } from "../config.ts";
import logger from "../utils/logger.ts";
import MongoWrapper from "./MongoWrapper.ts";

const TIMEOUT_MS = 5_000;

interface StoredRecord {
  _id: string;
}

export class RecordStore<Item extends StoredRecord> {
  public readonly records = new Map<string, Item>();
  private readonly collectionName: string;
  private isRead = false;

  public constructor(collectionName: string) {
    this.collectionName = collectionName;
  }

  private collection() {
    return MongoWrapper.getDb(String(MONGO_DB_NAME))?.collection<StoredRecord>(
      this.collectionName,
    );
  }

  /** Read what an earlier process stored; tried again on the next call until it works. */
  public async load(): Promise<void> {
    if (this.isRead) return;
    try {
      const stored = await this.collection()
        ?.find({}, { timeoutMS: TIMEOUT_MS })
        .toArray();
      if (!stored) return;
      for (const record of stored as unknown as Item[]) {
        if (!this.records.has(record._id)) this.records.set(record._id, record);
      }
      this.isRead = true;
    } catch (error: unknown) {
      logger.warn(
        `[RecordStore] ${this.collectionName} not readable: ${getErrorMessage(error)}`,
      );
    }
  }

  public async save(changed: Item[], removedIds: string[] = []): Promise<void> {
    if (changed.length === 0 && removedIds.length === 0) return;
    for (const record of changed) this.records.set(record._id, record);
    for (const id of removedIds) this.records.delete(id);
    try {
      await this.collection()?.bulkWrite(
        [
          ...changed.map((record) => ({
            replaceOne: {
              filter: { _id: record._id },
              replacement: record,
              upsert: true,
            },
          })),
          { deleteMany: { filter: { _id: { $in: removedIds } } } },
        ],
        { ordered: false, timeoutMS: TIMEOUT_MS },
      );
    } catch (error: unknown) {
      logger.warn(
        `[RecordStore] ${this.collectionName} not stored: ${getErrorMessage(error)}`,
      );
    }
  }

  /** Test hook — forgets everything, as a restart does. */
  public _resetForTests(): void {
    this.records.clear();
    this.isRead = false;
  }
}

import { getErrorMessage } from "@rodrigo-barraza/utilities-library";
import { HttpError } from "@rodrigo-barraza/utilities-library/service";
import MongoWrapper from "../wrappers/MongoWrapper.ts";
import { MONGO_DB_NAME } from "../config.ts";
import { COLLECTIONS } from "../constants.ts";
import logger from "../utils/logger.ts";
import type { ContainerStats, MetricsHistoryResult } from "../types.ts";
import { DateHelpers } from "../utils/DateHelpers.ts";

/** One container's samples in one time bucket. */
interface BucketDocument {
  _id: { container: string; device: string; bucket: number };
  cpu: number;
  cpuMax: number;
  mem: number;
  memMax: number;
  last: {
    t: Date;
    memLimit: number;
    netRx: number;
    netTx: number;
    pids: number;
  };
}

/** How often DockerStatsService persists a collector sample per device. */
export const PERSIST_INTERVAL_MS = 30_000;
const TTL_DAYS = 7;
const TTL_SECONDS = TTL_DAYS * 24 * 60 * 60;
const MAX_POINTS_PER_CONTAINER = 120;

/** Response key for one container's series — names repeat across devices. */
export function metricsSeriesKey(device: string, container: string): string {
  return `${device}/${container}`;
}

export default class ContainerMetricsService {
  static _initialized = false;

  public static async ensureCollection(): Promise<void> {
    const db = MongoWrapper.getDb(String(MONGO_DB_NAME));
    if (!db) {
      logger.warn(
        "[ContainerMetrics] MongoDB not connected — skipping collection setup",
      );
      return;
    }

    try {
      const collections = await db
        .listCollections({ name: COLLECTIONS.CONTAINER_METRICS })
        .toArray();

      if (collections.length === 0) {
        await db.createCollection(COLLECTIONS.CONTAINER_METRICS, {
          timeseries: {
            timeField: "timestamp",
            metaField: "metadata",
            granularity: "seconds",
          },
          expireAfterSeconds: TTL_SECONDS,
        });
        logger.success(
          `[ContainerMetrics] Created time-series collection "${COLLECTIONS.CONTAINER_METRICS}" (TTL: ${TTL_DAYS}d)`,
        );
      }

      const metricsCollection = db.collection(COLLECTIONS.CONTAINER_METRICS);
      await metricsCollection.createIndex(
        { "metadata.container": 1, "metadata.device": 1, timestamp: -1 },
        { name: "container_device_time_desc" },
      );

      ContainerMetricsService._initialized = true;
      logger.success("[ContainerMetrics] Indexes ensured");
    } catch (error: unknown) {
      if (
        error &&
        typeof error === "object" &&
        "codeName" in error &&
        error.codeName === "NamespaceExists"
      ) {
        ContainerMetricsService._initialized = true;
        logger.info("[ContainerMetrics] Collection already exists");
      } else {
        const errorMessage = getErrorMessage(error);
        logger.error(`[ContainerMetrics] Setup failed: ${errorMessage}`);
      }
    }
  }

  public static async persistSnapshot(
    deviceId: string,
    containers: ContainerStats[],
  ): Promise<void> {
    if (!ContainerMetricsService._initialized) return;

    const db = MongoWrapper.getDb(String(MONGO_DB_NAME));
    if (!db) return;

    const metricsCollection = db.collection(COLLECTIONS.CONTAINER_METRICS);
    const now = new Date();

    const documents = containers
      .filter((containerStats) => containerStats.cpu && containerStats.memory)
      .map((containerStats) => ({
        timestamp: now,
        metadata: {
          container: containerStats.name,
          device: deviceId,
        },
        cpu: containerStats.cpu.percent,
        memoryUsed: containerStats.memory.used,
        memoryLimit: containerStats.memory.limit,
        memoryPercent: containerStats.memory.percent,
        netRx: containerStats.network?.rx || 0,
        netTx: containerStats.network?.tx || 0,
        blockRead: containerStats.blockIO?.read || 0,
        blockWrite: containerStats.blockIO?.write || 0,
        pids: containerStats.pids || 0,
      }));

    if (documents.length === 0) return;

    try {
      await metricsCollection.insertMany(documents, { ordered: false });
    } catch (error: unknown) {
      const errorMessage = getErrorMessage(error);
      logger.warn(`[ContainerMetrics] Insert failed: ${errorMessage}`);
    }
  }

  /**
   * Each container's samples over the whole range, spread over at most
   * `limit` time buckets. A bucket nothing was sampled in has no point.
   */
  public static async getHistory({
    container,
    device,
    range = "1h",
    limit = MAX_POINTS_PER_CONTAINER,
  }: {
    container?: string;
    device?: string;
    range?: string;
    limit?: number;
  } = {}): Promise<MetricsHistoryResult> {
    // Nothing older than the collection's TTL exists — and an absurd range
    // ("99999999d") would otherwise produce an Invalid Date.
    const rangeMs = Math.min(
      DateHelpers.parseRangeToMilliseconds(range),
      TTL_SECONDS * 1000,
    );
    const bucketCount = Number.isFinite(limit)
      ? Math.min(Math.max(1, Math.floor(limit)), MAX_POINTS_PER_CONTAINER)
      : MAX_POINTS_PER_CONTAINER;
    const bucketMs = Math.max(1, Math.ceil(rangeMs / bucketCount));
    const now = Date.now();
    const since = new Date(now - rangeMs);

    const db = MongoWrapper.getDb(String(MONGO_DB_NAME));
    if (!db) {
      throw new HttpError("The stored container metrics are not there", 503);
    }

    const match: Record<string, unknown> = {
      timestamp: { $gte: since, $lt: new Date(now) },
    };
    if (container) match["metadata.container"] = container;
    if (device) match["metadata.device"] = device;

    let buckets: BucketDocument[];
    try {
      buckets = await db
        .collection(COLLECTIONS.CONTAINER_METRICS)
        .aggregate<BucketDocument>(bucketPipeline(match, since, bucketMs), {
          maxTimeMS: 15_000,
        })
        .toArray();
    } catch (error: unknown) {
      logger.error(
        `[ContainerMetrics] Query failed: ${getErrorMessage(error)}`,
      );
      throw new HttpError("The stored container metrics did not answer", 502);
    }

    return {
      containers: toSeries(buckets),
      range,
      since: since.toISOString(),
      bucketMs,
      samples: buckets.length,
    };
  }
}

function bucketPipeline(
  match: Record<string, unknown>,
  since: Date,
  bucketMs: number,
): Record<string, unknown>[] {
  return [
    { $match: match },
    {
      $group: {
        _id: {
          container: "$metadata.container",
          device: "$metadata.device",
          bucket: {
            $floor: {
              $divide: [{ $subtract: ["$timestamp", since] }, bucketMs],
            },
          },
        },
        cpu: { $avg: "$cpu" },
        cpuMax: { $max: "$cpu" },
        mem: { $avg: "$memoryUsed" },
        memMax: { $max: "$memoryUsed" },
        // Counters only mean something with the moment they were read at,
        // so the point's time is the time of its last sample ($top needs
        // MongoDB 5.2+).
        last: {
          $top: {
            sortBy: { timestamp: -1 },
            output: {
              t: "$timestamp",
              memLimit: "$memoryLimit",
              netRx: "$netRx",
              netTx: "$netTx",
              pids: "$pids",
            },
          },
        },
      },
    },
    { $sort: { "_id.bucket": 1 } },
  ];
}

function roundPercent(value: number): number {
  return Math.round(value * 100) / 100;
}

function toSeries(
  buckets: BucketDocument[],
): MetricsHistoryResult["containers"] {
  const containers: MetricsHistoryResult["containers"] = {};
  for (const { _id, cpu, cpuMax, mem, memMax, last } of buckets) {
    const key = metricsSeriesKey(_id.device, _id.container);
    containers[key] ??= {
      container: _id.container,
      device: _id.device,
      points: [],
    };
    containers[key].points.push({
      t: last.t,
      cpu: roundPercent(cpu),
      cpuMax: roundPercent(cpuMax),
      mem: Math.round(mem),
      memMax,
      memLimit: last.memLimit,
      netRx: last.netRx,
      netTx: last.netTx,
      pids: last.pids,
    });
  }
  return containers;
}

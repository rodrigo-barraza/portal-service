// ─── Own Records of External API Usage ─────────────────────────────
// The fleet's third-party API traffic as our own services record it, read
// straight from Mongo:
//
//   1. LLM / inference providers — prism-service's `requests` collection
//      (one document per generation, already the cost source of truth).
//      Local providers (ollama, vllm…) are skipped because they aren't
//      external.
//   2. Data-API fetchers — tools-service's `external-api-usage` collection
//      (daily per-host buckets written by its global-fetch instrumentation;
//      see tools-service/src/services/ExternalApiUsageService.ts).
//
// Google's rows are kept apart (`googleServices`): Cloud Monitoring counts
// the same calls (GoogleCloudUsageService), and external-usage/UsageMerge
// decides which of the two is shown.
// ─────────────────────────────────────────────────────────────────────

import {
  isLocalProvider,
  resolveProviderBaseType,
} from "@rodrigo-barraza/utilities-library/taxonomy";
import { getErrorMessage } from "@rodrigo-barraza/utilities-library";
import MongoWrapper from "../wrappers/MongoWrapper.ts";
import logger from "../utils/logger.ts";
import { createDedupedTtlCache } from "../utils/cache.ts";
import { usagePeriodStart } from "../utils/usagePeriod.ts";
import { PRISM_MONGO_DB_NAME, TOOLS_MONGO_DB_NAME } from "../config.ts";
import {
  addToDay,
  summarizeDays,
  toTimeSeries,
  type DailyCounts,
} from "./external-usage/DailyCounts.ts";
import { EXCLUDED_INFRASTRUCTURE_SERVICES } from "./external-usage/GoogleApiCatalog.ts";
import {
  GEMINI_LLM_IDENTIFIER,
  hostsForProviderKey,
  isGoogleApiHost,
  LLM_IDENTIFIER_PREFIX,
  resolveHostProvider,
  resolveLlmProvider,
  type HostProviderMetadata,
} from "./external-usage/ProviderCatalog.ts";
import type {
  ApiUsageSummary,
  CloudUsageTimeSeriesResponse,
  UsageCoverage,
} from "./external-usage/UsageTypes.ts";

const PRISM_REQUESTS_COLLECTION = "requests";
// Written by tools-service/src/services/ExternalApiUsageService.ts.
const EXTERNAL_API_USAGE_COLLECTION = "external-api-usage";

// A slow aggregation over prism's request log must not hold the
// dashboard (or the shared cache fetch) open indefinitely.
const QUERY_MAX_TIME_MS = 20_000;

export interface ProviderUsageSummaryResult {
  services: ApiUsageSummary[];
  /** Our own count of Google's APIs, which Cloud Monitoring may have too. */
  googleServices: ApiUsageSummary[];
  coverage: UsageCoverage[];
  unreachableSources: string[];
}

const usageCache = createDedupedTtlCache();
const CACHE_TTL_MILLISECONDS = 5 * 60 * 1000;

function periodStartIso(period: string): string {
  return usagePeriodStart(period).toISOString();
}

function periodStartDay(period: string): string {
  return periodStartIso(period).slice(0, 10);
}

interface LlmDailyRollup {
  _id: { provider: string; day: string };
  requests: number;
  errors: number;
  unknown: number;
  /** Succeeded, but its model has no known price. */
  unpriced: number;
  estimatedCost: number;
}

interface ToolsUsageBucket {
  service: string;
  host: string;
  date: string;
  requests: number;
  errors: number;
}

// ── Service ────────────────────────────────────────────────────────

export default class ExternalProviderUsageService {
  static isLlmIdentifier(serviceIdentifier: string): boolean {
    return serviceIdentifier.startsWith(LLM_IDENTIFIER_PREFIX);
  }

  static isValidServiceIdentifier(serviceIdentifier: string): boolean {
    return /^(llm:)?[a-z0-9][a-z0-9.-]{0,200}$/.test(serviceIdentifier);
  }

  static async getSummary(period = "30d"): Promise<ProviderUsageSummaryResult> {
    return usageCache.get(
      `provider-usage:summary:${period}`,
      CACHE_TTL_MILLISECONDS,
      () => ExternalProviderUsageService.computeSummary(period),
    );
  }

  private static async computeSummary(
    period: string,
  ): Promise<ProviderUsageSummaryResult> {
    const [llmResult, toolsResult] = await Promise.allSettled([
      ExternalProviderUsageService.aggregateLlmProviders(period),
      ExternalProviderUsageService.aggregateToolsProviders(period),
    ]);

    const services: ApiUsageSummary[] = [];
    const coverage: UsageCoverage[] = [];
    const unreachableSources: string[] = [];
    const take = (
      source: UsageCoverage["source"],
      label: string,
      result: PromiseSettledResult<ApiUsageSummary[]>,
    ) => {
      if (result.status === "fulfilled") {
        services.push(...result.value);
        coverage.push({ source, project: null, ok: true, reason: null });
        return;
      }
      unreachableSources.push(label);
      coverage.push({
        source,
        project: null,
        ok: false,
        reason: `The records of ${source} can't be read`,
      });
      logger.warn(
        `[ProviderUsage] ${source} records unavailable: ${getErrorMessage(result.reason)}`,
      );
    };
    take("prism-service", `prism (${PRISM_MONGO_DB_NAME})`, llmResult);
    take("tools-service", `tools (${TOOLS_MONGO_DB_NAME})`, toolsResult);

    const isGoogle = ({ serviceIdentifier }: ApiUsageSummary) =>
      serviceIdentifier === GEMINI_LLM_IDENTIFIER ||
      isGoogleApiHost(serviceIdentifier);
    return {
      services: services.filter((service) => !isGoogle(service)),
      googleServices: services.filter(isGoogle),
      coverage,
      unreachableSources,
    };
  }

  // ── Source 1: prism `requests` collection ────────────────────────

  private static getPrismRequestsCollection() {
    const database = MongoWrapper.getDb(String(PRISM_MONGO_DB_NAME));
    if (!database)
      throw new Error(`prism database "${PRISM_MONGO_DB_NAME}" not connected`);
    return database.collection(PRISM_REQUESTS_COLLECTION);
  }

  /**
   * Per-provider daily rollups from prism's request log. `createdAt` is an
   * ISO string, so string comparison and $substrCP both work; $toString
   * keeps any legacy Date-typed values from breaking the pipeline.
   */
  private static async queryLlmDailyRollups(period: string) {
    const collection =
      ExternalProviderUsageService.getPrismRequestsCollection();
    return collection
      .aggregate<LlmDailyRollup>(
        [
          {
            $match: {
              createdAt: { $gte: periodStartIso(period) },
              provider: { $ne: null },
            },
          },
          {
            $group: {
              _id: {
                provider: "$provider",
                day: { $substrCP: [{ $toString: "$createdAt" }, 0, 10] },
              },
              requests: { $sum: 1 },
              errors: { $sum: { $cond: [{ $eq: ["$success", false] }, 1, 0] } },
              // success:null is a request still running, or one whose
              // process died before it could record how it went.
              unknown: {
                $sum: { $cond: [{ $in: ["$success", [true, false]] }, 0, 1] },
              },
              unpriced: {
                $sum: {
                  $cond: [
                    {
                      $and: [
                        { $eq: ["$success", true] },
                        {
                          $eq: [{ $ifNull: ["$estimatedCost", null] }, null],
                        },
                      ],
                    },
                    1,
                    0,
                  ],
                },
              },
              estimatedCost: { $sum: { $ifNull: ["$estimatedCost", 0] } },
            },
          },
        ],
        { maxTimeMS: QUERY_MAX_TIME_MS },
      )
      .toArray();
  }

  private static async aggregateLlmProviders(
    period: string,
  ): Promise<ApiUsageSummary[]> {
    const rollups =
      await ExternalProviderUsageService.queryLlmDailyRollups(period);

    const perProvider = new Map<
      string,
      { estimatedCost: number; unpriced: number; days: DailyCounts }
    >();
    for (const rollup of rollups) {
      const provider = resolveProviderBaseType(
        String(rollup._id.provider || ""),
      );
      if (!provider || isLocalProvider(provider)) continue;

      let entry = perProvider.get(provider);
      if (!entry) {
        entry = { estimatedCost: 0, unpriced: 0, days: new Map() };
        perProvider.set(provider, entry);
      }
      entry.estimatedCost += rollup.estimatedCost;
      entry.unpriced += rollup.unpriced;
      addToDay(entry.days, rollup._id.day, rollup);
    }

    return [...perProvider].map(([provider, entry]): ApiUsageSummary => {
      const totals = summarizeDays(entry.days, periodStartDay(period));
      return {
        serviceIdentifier: `${LLM_IDENTIFIER_PREFIX}${provider}`,
        ...resolveLlmProvider(provider),
        consumer: "prism-service",
        source: "local",
        ...totals,
        estimatedCost:
          entry.estimatedCost > 0 ? entry.estimatedCost : undefined,
        costKnown: entry.unpriced === 0,
        pricedRequests: totals.totalRequests - entry.unpriced,
      };
    });
  }

  // ── Source 2: tools-service `external-api-usage` buckets ─────────

  private static getToolsUsageCollection() {
    const database = MongoWrapper.getDb(String(TOOLS_MONGO_DB_NAME));
    if (!database)
      throw new Error(`tools database "${TOOLS_MONGO_DB_NAME}" not connected`);
    return database.collection(EXTERNAL_API_USAGE_COLLECTION);
  }

  private static async aggregateToolsProviders(
    period: string,
  ): Promise<ApiUsageSummary[]> {
    const collection = ExternalProviderUsageService.getToolsUsageCollection();
    const buckets = await collection
      .find<ToolsUsageBucket>(
        { date: { $gte: periodStartDay(period) } },
        { maxTimeMS: QUERY_MAX_TIME_MS },
      )
      .toArray();

    const perProvider = new Map<
      string,
      {
        metadata: HostProviderMetadata;
        consumers: Set<string>;
        days: DailyCounts;
      }
    >();
    for (const bucket of buckets) {
      // Signing in to Google is not a use of an API, on either count
      if (EXCLUDED_INFRASTRUCTURE_SERVICES.has(bucket.host)) continue;
      const metadata = resolveHostProvider(bucket.host);

      let entry = perProvider.get(metadata.key);
      if (!entry) {
        entry = { metadata, consumers: new Set(), days: new Map() };
        perProvider.set(metadata.key, entry);
      }
      entry.consumers.add(bucket.service);
      addToDay(entry.days, bucket.date, { ...bucket, unknown: 0 });
    }

    return [...perProvider.values()].map(({ metadata, consumers, days }) => ({
      serviceIdentifier: metadata.key,
      displayName: metadata.displayName,
      category: metadata.category,
      consumer: [...consumers].sort().join(" + "),
      documentationUrl: metadata.documentationUrl,
      source: "local",
      // Its buckets are whole days, the first one included
      ...summarizeDays(days, null),
    }));
  }

  // ── Time series (expanded card) ───────────────────────────────────

  static async getTimeSeries(
    serviceIdentifier: string,
    period = "30d",
  ): Promise<CloudUsageTimeSeriesResponse> {
    return usageCache.get(
      `provider-usage:timeseries:${serviceIdentifier}:${period}`,
      CACHE_TTL_MILLISECONDS,
      () =>
        ExternalProviderUsageService.computeTimeSeries(
          serviceIdentifier,
          period,
        ),
    );
  }

  private static async computeTimeSeries(
    serviceIdentifier: string,
    period: string,
  ): Promise<CloudUsageTimeSeriesResponse> {
    const isLlm =
      ExternalProviderUsageService.isLlmIdentifier(serviceIdentifier);
    const days = isLlm
      ? await ExternalProviderUsageService.computeLlmDays(
          serviceIdentifier,
          period,
        )
      : await ExternalProviderUsageService.computeToolsDays(
          serviceIdentifier,
          period,
        );

    // Same name the summary card shows
    const displayName = isLlm
      ? resolveLlmProvider(
          serviceIdentifier.slice(LLM_IDENTIFIER_PREFIX.length),
        ).displayName
      : resolveHostProvider(serviceIdentifier).displayName;

    return {
      serviceIdentifier,
      displayName,
      source: "local",
      series: toTimeSeries(days, isLlm ? periodStartDay(period) : null),
      period,
      fetchedAt: new Date().toISOString(),
    };
  }

  private static async computeLlmDays(
    serviceIdentifier: string,
    period: string,
  ): Promise<DailyCounts> {
    const provider = serviceIdentifier.slice(LLM_IDENTIFIER_PREFIX.length);
    const rollups =
      await ExternalProviderUsageService.queryLlmDailyRollups(period);

    const days: DailyCounts = new Map();
    for (const rollup of rollups) {
      if (
        resolveProviderBaseType(String(rollup._id.provider || "")) !== provider
      )
        continue;
      addToDay(days, rollup._id.day, rollup);
    }
    return days;
  }

  private static async computeToolsDays(
    serviceIdentifier: string,
    period: string,
  ): Promise<DailyCounts> {
    const collection = ExternalProviderUsageService.getToolsUsageCollection();
    const buckets = await collection
      .find<ToolsUsageBucket>(
        {
          host: { $in: hostsForProviderKey(serviceIdentifier) },
          date: { $gte: periodStartDay(period) },
        },
        { maxTimeMS: QUERY_MAX_TIME_MS },
      )
      .toArray();

    const days: DailyCounts = new Map();
    for (const bucket of buckets) {
      addToDay(days, bucket.date, { ...bucket, unknown: 0 });
    }
    return days;
  }
}

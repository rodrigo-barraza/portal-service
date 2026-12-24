import { MetricServiceClient, protos } from "@google-cloud/monitoring";
import { getErrorMessage } from "@rodrigo-barraza/utilities-library";
import logger from "../utils/logger.ts";
import {
  GOOGLE_ANALYTICS_CREDENTIALS,
  GOOGLE_CLOUD_MONITORING_PROJECT_ID,
} from "../config.ts";
import { createDedupedTtlCache } from "../utils/cache.ts";
import { parseServiceAccountCredentials } from "../utils/googleCredentials.ts";
import { usagePeriodStart } from "../utils/usagePeriod.ts";
import {
  addToDay,
  summarizeDays,
  toTimeSeries,
  type DailyCounts,
} from "./external-usage/DailyCounts.ts";
import {
  EXCLUDED_INFRASTRUCTURE_SERVICES,
  resolveApiMetadata,
} from "./external-usage/GoogleApiCatalog.ts";
import type {
  ApiUsageSummary,
  CloudUsageTimeSeriesResponse,
} from "./external-usage/UsageTypes.ts";

const SERVICE_IDENTIFIER_PATTERN = /^[a-z0-9][a-z0-9.-]{0,200}$/;

// ── Types ──────────────────────────────────────────────────────────

/** What one monitored project answered. */
export interface CloudProjectAnswer {
  projectId: string;
  ok: boolean;
  /** Plain words for why it didn't answer. */
  reason: string | null;
}

export interface CloudUsageSummaryResponse {
  services: ApiUsageSummary[];
  projects: CloudProjectAnswer[];
  projectId: string;
  projectIds: string[];
  unreachableProjectIds: string[];
}

// ── Cache ──────────────────────────────────────────────────────────

const usageCache = createDedupedTtlCache();
const CACHE_TTL_MILLISECONDS = 5 * 60 * 1000; // 5 minutes

function periodToInterval(period: string) {
  const nowMs = Date.now();
  return {
    startTime: {
      seconds: Math.floor(usagePeriodStart(period, nowMs).getTime() / 1000),
    },
    endTime: { seconds: Math.floor(nowMs / 1000) },
  };
}

/** The day a period starts in, counted only from that moment on. */
function partialFirstDay(period: string): string {
  return usagePeriodStart(period).toISOString().slice(0, 10);
}

// ── Answers ────────────────────────────────────────────────────────

const GRPC_FAILURES: Record<number, string> = {
  4: "Cloud Monitoring didn't answer in time",
  5: "Cloud Monitoring doesn't know this project",
  7: "Our service account may not read this project: it needs the Monitoring Viewer role there",
  8: "Cloud Monitoring's quota is used up",
  14: "Cloud Monitoring can't be reached",
  16: "Cloud Monitoring didn't accept our service account",
};

/** Why a query failed, in words fit for the page; the error itself stays in the log. */
export function cloudFailureWords(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  // The same refusal as a missing role, which granting one doesn't mend
  if (code === 7 && /billing/i.test(getErrorMessage(error))) {
    return "Billing is off for this project, and Cloud Monitoring answers only where it's on";
  }
  return (
    (typeof code === "number" ? GRPC_FAILURES[code] : undefined) ??
    "Cloud Monitoring's figures can't be read"
  );
}

/** One time series' points into days, by the outcome its response code stands for. */
function addTimeSeries(
  days: DailyCounts,
  timeSeries: protos.google.monitoring.v3.ITimeSeries,
): void {
  const codeClass = timeSeries.metric?.labels?.response_code_class;
  const isError = codeClass === "4xx" || codeClass === "5xx";
  for (const point of timeSeries.points || []) {
    const endSeconds = point.interval?.endTime?.seconds;
    if (!endSeconds) continue;
    const requests = Number(point.value?.int64Value || 0);
    addToDay(
      days,
      new Date(Number(endSeconds) * 1000).toISOString().slice(0, 10),
      {
        requests,
        errors: isError ? requests : 0,
        unknown: codeClass ? 0 : requests,
      },
    );
  }
}

/** Every service with traffic, minus the console's and the monitoring pipeline's own. */
export function summarizeTimeSeries(
  timeSeries: protos.google.monitoring.v3.ITimeSeries[],
  firstDay: string,
): ApiUsageSummary[] {
  const daysByService = new Map<string, DailyCounts>();
  for (const singleTimeSeries of timeSeries) {
    const service = singleTimeSeries.resource?.labels?.service;
    if (!service) continue;
    const days = daysByService.get(service) ?? new Map();
    addTimeSeries(days, singleTimeSeries);
    daysByService.set(service, days);
  }

  const services: ApiUsageSummary[] = [];
  const excluded: string[] = [];
  for (const [serviceIdentifier, days] of daysByService) {
    const totals = summarizeDays(days, firstDay);
    if (EXCLUDED_INFRASTRUCTURE_SERVICES.has(serviceIdentifier)) {
      excluded.push(`${serviceIdentifier}=${totals.totalRequests}`);
    } else if (totals.totalRequests > 0) {
      services.push({
        serviceIdentifier,
        ...resolveApiMetadata(serviceIdentifier),
        source: "cloud",
        ...totals,
      });
    }
  }

  if (excluded.length > 0) {
    logger.info(
      `[CloudUsage] Excluded console/infra traffic: ${excluded.join(", ")}`,
    );
  }
  return services;
}

// ── Service ────────────────────────────────────────────────────────

type MonitoringTimeSeries = protos.google.monitoring.v3.ITimeSeries[];

export default class GoogleCloudUsageService {
  private static monitoringClient: MetricServiceClient | null = null;
  private static cachedProjectIds: string[] | null = null;

  private static getClient(): {
    client: MetricServiceClient;
    projectIds: string[];
  } {
    if (
      GoogleCloudUsageService.monitoringClient &&
      GoogleCloudUsageService.cachedProjectIds
    ) {
      return {
        client: GoogleCloudUsageService.monitoringClient,
        projectIds: GoogleCloudUsageService.cachedProjectIds,
      };
    }

    const credentials = parseServiceAccountCredentials(
      GOOGLE_ANALYTICS_CREDENTIALS,
    );

    GoogleCloudUsageService.monitoringClient = new MetricServiceClient({
      credentials: {
        client_email: credentials.client_email,
        private_key: credentials.private_key,
      },
      projectId: credentials.project_id,
    });

    // GOOGLE_CLOUD_MONITORING_PROJECT_ID is a comma-separated list — our API
    // keys live in a different GCP project (gen-lang-client-…) than the
    // service account / GA4 project (rod-dev-…), and both carry API traffic.
    const configuredProjectIds = (GOOGLE_CLOUD_MONITORING_PROJECT_ID || "")
      .split(",")
      .map((projectId) => projectId.trim())
      .filter(Boolean);
    const projectIds = [
      ...new Set(
        configuredProjectIds.length > 0
          ? configuredProjectIds
          : [credentials.project_id],
      ),
    ];
    GoogleCloudUsageService.cachedProjectIds = projectIds;
    logger.success(
      `[CloudUsage] Monitoring client initialized — querying projects: ${projectIds.join(", ")}`,
    );

    return {
      client: GoogleCloudUsageService.monitoringClient,
      projectIds,
    };
  }

  /** Release the gRPC channel (shutdown). */
  static async close(): Promise<void> {
    const client = GoogleCloudUsageService.monitoringClient;
    GoogleCloudUsageService.monitoringClient = null;
    GoogleCloudUsageService.cachedProjectIds = null;
    await client?.close();
  }

  static isValidServiceIdentifier(serviceIdentifier: string): boolean {
    return SERVICE_IDENTIFIER_PATTERN.test(serviceIdentifier);
  }

  /**
   * Query one metric filter across every configured project, tolerating
   * per-project failures (e.g. the service account lacking monitoring.viewer
   * on a project) so one bad grant doesn't blank the whole dashboard.
   */
  private static async listTimeSeriesAcrossProjects(
    filter: string,
    period: string,
  ): Promise<{
    timeSeries: MonitoringTimeSeries;
    projects: CloudProjectAnswer[];
  }> {
    const { client, projectIds } = GoogleCloudUsageService.getClient();
    const interval = periodToInterval(period);

    const results = await Promise.allSettled(
      projectIds.map((projectId) =>
        client.listTimeSeries({
          name: client.projectPath(projectId),
          filter,
          interval,
          view: "FULL",
        }),
      ),
    );

    const timeSeries: MonitoringTimeSeries = [];
    const projects = results.map((result, index): CloudProjectAnswer => {
      const projectId = projectIds[index];
      if (result.status === "fulfilled") {
        timeSeries.push(...result.value[0]);
        return { projectId, ok: true, reason: null };
      }
      const reason = cloudFailureWords(result.reason);
      logger.warn(
        `[CloudUsage] Project ${projectId} unread — ${reason}: ${getErrorMessage(result.reason)}`,
      );
      return { projectId, ok: false, reason };
    });

    return { timeSeries, projects };
  }

  static async getSummary(period = "30d"): Promise<CloudUsageSummaryResponse> {
    return usageCache.get(
      `cloud-usage:summary:${period}`,
      CACHE_TTL_MILLISECONDS,
      () => GoogleCloudUsageService.computeSummary(period),
    );
  }

  private static async computeSummary(
    period: string,
  ): Promise<CloudUsageSummaryResponse> {
    // No service filter — discover everything with traffic, then classify.
    const { timeSeries, projects } =
      await GoogleCloudUsageService.listTimeSeriesAcrossProjects(
        `metric.type = "serviceruntime.googleapis.com/api/request_count"`,
        period,
      );
    const projectIds = projects
      .filter((project) => project.ok)
      .map((project) => project.projectId);

    return {
      services: summarizeTimeSeries(timeSeries, partialFirstDay(period)),
      projects,
      projectId: projectIds.join(" + "),
      projectIds,
      unreachableProjectIds: projects
        .filter((project) => !project.ok)
        .map((project) => project.projectId),
    };
  }

  static async getTimeSeries(
    serviceIdentifier: string,
    period = "30d",
  ): Promise<CloudUsageTimeSeriesResponse> {
    if (!GoogleCloudUsageService.isValidServiceIdentifier(serviceIdentifier)) {
      throw new Error(`Invalid service identifier: ${serviceIdentifier}`);
    }

    return usageCache.get(
      `cloud-usage:timeseries:${serviceIdentifier}:${period}`,
      CACHE_TTL_MILLISECONDS,
      () =>
        GoogleCloudUsageService.computeTimeSeries(serviceIdentifier, period),
    );
  }

  private static async computeTimeSeries(
    serviceIdentifier: string,
    period: string,
  ): Promise<CloudUsageTimeSeriesResponse> {
    const { timeSeries, projects } =
      await GoogleCloudUsageService.listTimeSeriesAcrossProjects(
        `metric.type = "serviceruntime.googleapis.com/api/request_count" AND resource.labels.service = "${serviceIdentifier}"`,
        period,
      );

    // A project the summary counted and this query didn't would show as days
    // without calls. One the summary couldn't read either is missing in both.
    const { projectIds } = await GoogleCloudUsageService.getSummary(period);
    const lost = projects.filter(
      ({ projectId, ok }) => !ok && projectIds.includes(projectId),
    );
    if (lost.length > 0 || !projects.some(({ ok }) => ok))
      throw new Error(
        `No answer for ${serviceIdentifier} from ${lost.map(({ projectId }) => projectId).join(", ") || "any project"}`,
      );

    const days: DailyCounts = new Map();
    for (const singleTimeSeries of timeSeries)
      addTimeSeries(days, singleTimeSeries);

    return {
      serviceIdentifier,
      displayName: resolveApiMetadata(serviceIdentifier).displayName,
      source: "cloud",
      series: toTimeSeries(days, partialFirstDay(period)),
      period,
      fetchedAt: new Date().toISOString(),
    };
  }
}

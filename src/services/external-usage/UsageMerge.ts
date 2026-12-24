// ─── Usage Merge ────────────────────────────────────────────
// Google's calls are recorded twice: by Cloud Monitoring, which counts
// every consumer of a project, and by prism-service and tools-service,
// which count their own. This decides, API by API, which of the two is
// shown — always one, never both. Pure.

import type { CloudUsageSummaryResponse } from "../GoogleCloudUsageService.ts";
import { GEMINI_SERVICE, servicesBehindHost } from "./GoogleApiCatalog.ts";
import { GEMINI_LLM_IDENTIFIER } from "./ProviderCatalog.ts";
import {
  CLOUD_MONITORING_SOURCE,
  type ApiUsageSummary,
  type UsageCoverage,
} from "./UsageTypes.ts";

type CloudAnswer = Pick<CloudUsageSummaryResponse, "services" | "projects">;

/** Cloud Monitoring's names for what one of our own Google rows counts. */
function cloudNamesOf(localIdentifier: string): string[] {
  return localIdentifier === GEMINI_LLM_IDENTIFIER
    ? [GEMINI_SERVICE]
    : servicesBehindHost(localIdentifier);
}

/**
 * Whether a Google API is counted from our own records: no project that
 * answered this time reports it. That holds for a project that couldn't be
 * read and for calls made with a key of a project we don't watch.
 */
export function isCountedLocally(
  localIdentifier: string,
  cloud: CloudAnswer | null,
): boolean {
  const reported = new Set(
    cloud?.services.map((service) => service.serviceIdentifier),
  );
  return !cloudNamesOf(localIdentifier).some((name) => reported.has(name));
}

/** Google's rows for the dashboard: Cloud Monitoring's, and our own where it has none. */
export function mergeGoogleUsage(
  cloud: CloudAnswer | null,
  localGoogle: ApiUsageSummary[],
): ApiUsageSummary[] {
  const localGemini = localGoogle.find(
    (service) => service.serviceIdentifier === GEMINI_LLM_IDENTIFIER,
  );
  const cloudServices = (cloud?.services ?? []).map((service) =>
    // Cloud Monitoring counts requests and knows no prices
    service.serviceIdentifier === GEMINI_SERVICE && localGemini
      ? {
          ...service,
          estimatedCost: localGemini.estimatedCost,
          costKnown: localGemini.costKnown,
        }
      : service,
  );
  return [
    ...cloudServices,
    ...localGoogle.filter((service) =>
      isCountedLocally(service.serviceIdentifier, cloud),
    ),
  ];
}

/**
 * Cloud Monitoring's part of the coverage. `failure` says why it gave no
 * answer at all; `rows` are the merged ones, for saying what stands in.
 */
export function googleCoverage(
  cloud: CloudAnswer | null,
  failure: string | null,
  rows: ApiUsageSummary[],
): UsageCoverage[] {
  const source = CLOUD_MONITORING_SOURCE;
  const instead = rows.some((service) => service.source === "local")
    ? ". Our own records are counted instead"
    : "";
  if (!cloud) {
    return [
      { source, project: null, ok: false, reason: `${failure}${instead}` },
    ];
  }
  return cloud.projects.map(({ projectId, ok, reason }) => ({
    source,
    project: projectId,
    ok,
    reason: ok ? null : `${reason}${instead}`,
  }));
}

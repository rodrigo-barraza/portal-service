// ─── Usage Merge ────────────────────────────────────────────
// Google's calls are recorded twice: by Cloud Monitoring, which counts
// every consumer of the projects it may read, and by prism-service and
// tools-service, which count their own. Our records only know the host of
// a call, and a host may stand before many APIs, so one source is chosen
// for all that is behind a host: the one that counted more. Always one,
// never both. Pure.

import type { CloudUsageSummaryResponse } from "../GoogleCloudUsageService.ts";
import { GEMINI_SERVICE, hostGroupOf } from "./GoogleApiCatalog.ts";
import { GEMINI_LLM_IDENTIFIER } from "./ProviderCatalog.ts";
import {
  CLOUD_MONITORING_SOURCE,
  type ApiUsageSummary,
  type UsageCoverage,
} from "./UsageTypes.ts";

type CloudAnswer = Pick<CloudUsageSummaryResponse, "services" | "projects">;

/** The rows that may count the same calls as this one share its group. */
export function groupOf(serviceIdentifier: string): string {
  return serviceIdentifier === GEMINI_LLM_IDENTIFIER
    ? GEMINI_SERVICE
    : hostGroupOf(serviceIdentifier);
}

function requestsByGroup(rows: ApiUsageSummary[]): Map<string, number> {
  const requests = new Map<string, number>();
  for (const { serviceIdentifier, totalRequests } of rows) {
    const group = groupOf(serviceIdentifier);
    requests.set(group, (requests.get(group) ?? 0) + totalRequests);
  }
  return requests;
}

/** Which rows of either source are the ones to show. */
function chooseRows(
  cloudRows: ApiUsageSummary[],
  localRows: ApiUsageSummary[],
): (row: ApiUsageSummary) => boolean {
  const cloud = requestsByGroup(cloudRows);
  const local = requestsByGroup(localRows);
  return ({ serviceIdentifier, source }) => {
    const group = groupOf(serviceIdentifier);
    const isCloudShown = (cloud.get(group) ?? -1) >= (local.get(group) ?? 0);
    return (source === "cloud") === isCloudShown;
  };
}

/**
 * Cloud Monitoring knows no prices, so its Gemini row has the spend our own
 * records priced, and says of how many of its calls that is.
 */
function withSpend(
  cloudGemini: ApiUsageSummary,
  localGemini: ApiUsageSummary | undefined,
): ApiUsageSummary {
  const pricedRequests = localGemini?.pricedRequests ?? 0;
  return {
    ...cloudGemini,
    estimatedCost: localGemini?.estimatedCost,
    pricedRequests,
    costKnown: pricedRequests >= cloudGemini.totalRequests,
  };
}

/** Google's rows for the dashboard, each API from one source. */
export function mergeGoogleUsage(
  cloud: CloudAnswer | null,
  localGoogle: ApiUsageSummary[],
): ApiUsageSummary[] {
  const cloudRows = cloud?.services ?? [];
  const localGemini = localGoogle.find(
    (service) => service.serviceIdentifier === GEMINI_LLM_IDENTIFIER,
  );
  return [...cloudRows, ...localGoogle]
    .filter(chooseRows(cloudRows, localGoogle))
    .map((service) =>
      service.serviceIdentifier === GEMINI_SERVICE && service.source === "cloud"
        ? withSpend(service, localGemini)
        : service,
    );
}

/**
 * Whether the card of this name shows Cloud Monitoring's count, for its
 * chart to be read there too. A page opened before the choice turned still
 * has the other source's cards, and a name only one source uses tells.
 */
export function isShownFromCloud(
  serviceIdentifier: string,
  cloud: CloudAnswer | null,
  localGoogle: ApiUsageSummary[],
): boolean {
  const cloudRows = cloud?.services ?? [];
  const isNamed = (service: ApiUsageSummary) =>
    service.serviceIdentifier === serviceIdentifier;
  const cloudRow = cloudRows.find(isNamed);
  if (!cloudRow) return false;
  return (
    !localGoogle.some(isNamed) || chooseRows(cloudRows, localGoogle)(cloudRow)
  );
}

/** Our own rows that count the calls of this name: its own, or all of its group's. */
export function ownRowsFor(
  serviceIdentifier: string,
  localGoogle: ApiUsageSummary[],
): ApiUsageSummary[] {
  const own = localGoogle.filter(
    (service) => service.serviceIdentifier === serviceIdentifier,
  );
  return own.length > 0
    ? own
    : localGoogle.filter(
        (service) =>
          groupOf(service.serviceIdentifier) === groupOf(serviceIdentifier),
      );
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
  const hasOwnRows = rows.some((service) => service.source === "local");
  const instead = hasOwnRows ? ". Our own records are counted instead" : "";
  if (!cloud) {
    return [
      { source, project: null, ok: false, reason: `${failure}${instead}` },
    ];
  }
  const isPartial = cloud.projects.some((project) => project.ok);
  const consequence = isPartial
    ? `. Google's counts are partial without it${hasOwnRows ? ", so our own records are shown where they counted more" : ""}`
    : instead;
  return cloud.projects.map(({ projectId, ok, reason }) => ({
    source,
    project: projectId,
    ok,
    reason: ok ? null : `${reason}${consequence}`,
  }));
}

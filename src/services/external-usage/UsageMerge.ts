// ─── Usage Merge ────────────────────────────────────────────
// Google's calls are recorded twice: by Cloud Monitoring, which counts
// every consumer of the projects it may read, and by prism-service and
// tools-service, which count their own. The same API is shown from the
// source that counted more of it, always one, never both. Our own records
// only know the host of a call, and two hosts stand before many APIs: what
// was called there can be any API that Cloud Monitoring names. Pure.

import type { CloudUsageSummaryResponse } from "../GoogleCloudUsageService.ts";
import {
  GEMINI_SERVICE,
  hostGroupOf,
  isSharedHost,
} from "./GoogleApiCatalog.ts";
import { GEMINI_LLM_IDENTIFIER } from "./ProviderCatalog.ts";
import {
  CLOUD_MONITORING_SOURCE,
  type ApiUsageSummary,
  type UsageCoverage,
} from "./UsageTypes.ts";

type CloudAnswer = Pick<CloudUsageSummaryResponse, "services" | "projects">;

/** Which API a name stands for: prism's records call Gemini by its provider. */
function identityOf(serviceIdentifier: string): string {
  return serviceIdentifier === GEMINI_LLM_IDENTIFIER
    ? GEMINI_SERVICE
    : serviceIdentifier;
}

function identityOfRow({ serviceIdentifier }: ApiUsageSummary): string {
  return identityOf(serviceIdentifier);
}

function requestsOf(rows: ApiUsageSummary[]): number {
  return rows.reduce((sum, { totalRequests }) => sum + totalRequests, 0);
}

function fromSource(
  rows: ApiUsageSummary[],
  source: ApiUsageSummary["source"],
): ApiUsageSummary[] {
  return rows.filter((row) => row.source === source);
}

/** Of rows about the same calls, those of the source that counted more. */
function chooseSource(rows: ApiUsageSummary[]): ApiUsageSummary[] {
  const cloud = fromSource(rows, "cloud");
  const local = fromSource(rows, "local");
  return requestsOf(cloud) >= requestsOf(local) && cloud.length > 0
    ? cloud
    : local;
}

/**
 * The rows to show of the APIs behind one host. APIs with a name of their
 * own are apart from each other, so each is chosen for itself. What only
 * has the host's name may be any of them, and stands beside no other
 * source's rows: it is shown when that makes for more calls.
 */
function chooseBehindHost(rows: ApiUsageSummary[]): ApiUsageSummary[] {
  const named = rows.filter((row) => !isSharedHost(identityOfRow(row)));
  const byName = [...Map.groupBy(named, identityOfRow).values()].flatMap(
    chooseSource,
  );
  return [fromSource(rows, "cloud"), fromSource(rows, "local")].reduce(
    (best, other) => (requestsOf(other) > requestsOf(best) ? other : best),
    byName,
  );
}

/** The rows of both sources that are the ones to show. */
function chooseRows(
  cloudRows: ApiUsageSummary[],
  localRows: ApiUsageSummary[],
): Set<ApiUsageSummary> {
  const behindHosts = Map.groupBy([...cloudRows, ...localRows], (row) =>
    hostGroupOf(identityOfRow(row)),
  );
  return new Set([...behindHosts.values()].flatMap(chooseBehindHost));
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
  const chosen = chooseRows(cloudRows, localGoogle);
  return [...cloudRows, ...localGoogle]
    .filter((service) => chosen.has(service))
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
  const cloudRow = cloudRows.find(
    (service) => service.serviceIdentifier === serviceIdentifier,
  );
  if (!cloudRow) return false;
  return (
    !hasOwnCard(serviceIdentifier, localGoogle) ||
    chooseRows(cloudRows, localGoogle).has(cloudRow)
  );
}

/** Whether our own records have a row of exactly this name, which is what a card of ours shows. */
export function hasOwnCard(
  serviceIdentifier: string,
  localGoogle: ApiUsageSummary[],
): boolean {
  return localGoogle.some((row) => row.serviceIdentifier === serviceIdentifier);
}

/** Our own rows that count this API, by whichever of its names. */
export function ownRowsFor(
  serviceIdentifier: string,
  localGoogle: ApiUsageSummary[],
): ApiUsageSummary[] {
  return localGoogle.filter(
    (row) => identityOfRow(row) === identityOf(serviceIdentifier),
  );
}

/**
 * Our own row for the host this API shares with others, whose calls may be
 * any of theirs; undefined where it has a host to itself or none was made.
 */
export function sharedRowFor(
  serviceIdentifier: string,
  localGoogle: ApiUsageSummary[],
): ApiUsageSummary | undefined {
  const host = hostGroupOf(serviceIdentifier);
  return host === serviceIdentifier
    ? undefined
    : localGoogle.find((row) => row.serviceIdentifier === host);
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

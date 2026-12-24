// ─── Google Chart ───────────────────────────────────────────
// The daily series behind a Google API's card, from the source its card is
// counted from. A query Cloud Monitoring fails must not draw as "no
// calls": our own records stand in, or the chart fails too. Another API's
// calls never stand in for this one's.

import { getErrorMessage } from "@rodrigo-barraza/utilities-library";
import logger from "../../utils/logger.ts";
import ExternalProviderUsageService from "../ExternalProviderUsageService.ts";
import GoogleCloudUsageService from "../GoogleCloudUsageService.ts";
import { addSeriesUp } from "./DailyCounts.ts";
import { isShownFromCloud, ownRowsFor, sharedRowFor } from "./UsageMerge.ts";
import type {
  ApiUsageSummary,
  CloudUsageTimeSeriesResponse,
} from "./UsageTypes.ts";

const NO_CLOUD_ANSWER =
  "Cloud Monitoring gave no answer for this API, so these are the calls in our own records";

/** Our own series of one API, which may be recorded under more than one name. */
async function ownTimeSeries(
  serviceIdentifier: string,
  period: string,
  rows: ApiUsageSummary[],
): Promise<CloudUsageTimeSeriesResponse> {
  // Without a row, there are no calls to show and an empty series says so
  const names =
    rows.length > 0
      ? rows.map((row) => row.serviceIdentifier)
      : [serviceIdentifier];
  const answers = await Promise.all(
    names.map((name) =>
      ExternalProviderUsageService.getTimeSeries(name, period),
    ),
  );
  return {
    ...answers[0],
    serviceIdentifier,
    series: addSeriesUp(answers.map((answer) => answer.series)),
  };
}

/** The series of the host an API shares with others, marked as such. */
async function sharedTimeSeries(
  serviceIdentifier: string,
  period: string,
  { serviceIdentifier: host }: ApiUsageSummary,
): Promise<CloudUsageTimeSeriesResponse> {
  return {
    ...(await ExternalProviderUsageService.getTimeSeries(host, period)),
    serviceIdentifier,
    source: "local-shared",
    reason: `Our own records know these calls only by their host, ${host}, which serves several APIs. This counts all of them together, not this API alone`,
  };
}

export async function getGoogleTimeSeries(
  serviceIdentifier: string,
  period: string,
): Promise<CloudUsageTimeSeriesResponse> {
  const [cloud, { googleServices }] = await Promise.all([
    GoogleCloudUsageService.getSummary(period).catch(() => null),
    ExternalProviderUsageService.getSummary(period),
  ]);
  const ownRows = ownRowsFor(serviceIdentifier, googleServices);
  const sharedRow = sharedRowFor(serviceIdentifier, googleServices);

  const isFromCloud = isShownFromCloud(
    serviceIdentifier,
    cloud,
    googleServices,
  );
  if (isFromCloud) {
    try {
      return await GoogleCloudUsageService.getTimeSeries(
        serviceIdentifier,
        period,
      );
    } catch (error: unknown) {
      if (ownRows.length === 0 && !sharedRow) throw error;
      logger.warn(
        `[ExternalApis] Our own records stand in for ${serviceIdentifier}: ${getErrorMessage(error)}`,
      );
    }
  }
  if (ownRows.length === 0) {
    if (sharedRow)
      return sharedTimeSeries(serviceIdentifier, period, sharedRow);
    if (!cloud?.projects.some(({ ok }) => ok))
      throw new Error("Cloud Monitoring gave no answer and we have no records");
  }

  const own = await ownTimeSeries(serviceIdentifier, period, ownRows);
  if (!isFromCloud) return own;
  const elsewhere = sharedRow
    ? `. More of them may be among those to ${sharedRow.serviceIdentifier}, a host that serves several APIs`
    : "";
  return { ...own, reason: `${NO_CLOUD_ANSWER}${elsewhere}` };
}

// ─── Google Chart ───────────────────────────────────────────
// The daily series behind a Google API's card, from the source its card is
// counted from. A query Cloud Monitoring fails must not draw as "no
// calls": our own records stand in, or the chart fails too.

import { getErrorMessage } from "@rodrigo-barraza/utilities-library";
import logger from "../../utils/logger.ts";
import ExternalProviderUsageService from "../ExternalProviderUsageService.ts";
import GoogleCloudUsageService from "../GoogleCloudUsageService.ts";
import { addSeriesUp } from "./DailyCounts.ts";
import { resolveGoogleHost } from "./GoogleApiCatalog.ts";
import { groupOf, isShownFromCloud, ownRowsFor } from "./UsageMerge.ts";
import type {
  ApiUsageSummary,
  CloudUsageTimeSeriesResponse,
} from "./UsageTypes.ts";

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
  const [first] = answers;
  return {
    ...first,
    serviceIdentifier,
    displayName:
      answers.length === 1
        ? first.displayName
        : resolveGoogleHost(groupOf(serviceIdentifier)).displayName,
    series: addSeriesUp(answers.map((answer) => answer.series)),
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

  if (isShownFromCloud(serviceIdentifier, cloud, googleServices)) {
    try {
      return await GoogleCloudUsageService.getTimeSeries(
        serviceIdentifier,
        period,
      );
    } catch (error: unknown) {
      if (ownRows.length === 0) throw error;
      logger.warn(
        `[ExternalApis] Our own records stand in for ${serviceIdentifier}: ${getErrorMessage(error)}`,
      );
    }
  } else if (ownRows.length === 0 && !cloud?.projects.some(({ ok }) => ok)) {
    throw new Error("Cloud Monitoring gave no answer and we have no records");
  }
  return ownTimeSeries(serviceIdentifier, period, ownRows);
}

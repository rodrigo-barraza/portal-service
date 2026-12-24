// ─── Google Chart ───────────────────────────────────────────
// The daily series behind a Google API's card, from the source its card is
// counted from, so that both add up to the same. A query Cloud Monitoring
// fails must not draw as "no calls": our own records stand in, or the
// chart fails too. Another API's calls never stand in for this one's.

import { getErrorMessage } from "@rodrigo-barraza/utilities-library";
import logger from "../../utils/logger.ts";
import ExternalProviderUsageService from "../ExternalProviderUsageService.ts";
import GoogleCloudUsageService from "../GoogleCloudUsageService.ts";
import { addSeriesUp } from "./DailyCounts.ts";
import {
  hasOwnCard,
  isShownFromCloud,
  ownRowsFor,
  sharedRowFor,
} from "./UsageMerge.ts";
import type {
  ApiUsageSummary,
  CloudUsageTimeSeriesResponse,
} from "./UsageTypes.ts";

const NO_CLOUD_ANSWER =
  "Cloud Monitoring gave no answer for this API, so these are the calls in our own records";

/**
 * Our own series in the place of a cloud card's, whose one name covers all
 * the names we record the API under.
 */
async function standInTimeSeries(
  serviceIdentifier: string,
  period: string,
  rows: ApiUsageSummary[],
): Promise<CloudUsageTimeSeriesResponse> {
  const answers = await Promise.all(
    rows.map((row) =>
      ExternalProviderUsageService.getTimeSeries(row.serviceIdentifier, period),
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

/**
 * `cardSource` is what the card on the page was counted from. The choice may
 * have turned since the page was opened; without it, today's is taken.
 */
export async function getGoogleTimeSeries(
  serviceIdentifier: string,
  period: string,
  cardSource?: ApiUsageSummary["source"],
): Promise<CloudUsageTimeSeriesResponse> {
  if (cardSource === "local")
    return ExternalProviderUsageService.getTimeSeries(
      serviceIdentifier,
      period,
    );
  const [cloud, { googleServices }] = await Promise.all([
    GoogleCloudUsageService.getSummary(period).catch(() => null),
    ExternalProviderUsageService.getSummary(period),
  ]);
  const isFromCloud =
    cardSource === "cloud"
      ? Boolean(
          cloud?.services.some(
            (row) => row.serviceIdentifier === serviceIdentifier,
          ),
        )
      : isShownFromCloud(serviceIdentifier, cloud, googleServices);
  // A card of our own counts what has its very name; another name of the
  // same API is on a card of its own.
  if (
    !isFromCloud &&
    cardSource !== "cloud" &&
    hasOwnCard(serviceIdentifier, googleServices)
  )
    return ExternalProviderUsageService.getTimeSeries(
      serviceIdentifier,
      period,
    );

  const ownRows = ownRowsFor(serviceIdentifier, googleServices);
  const sharedRow = sharedRowFor(serviceIdentifier, googleServices);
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
    // Neither source has a call of it, and an empty series says so
    return ExternalProviderUsageService.getTimeSeries(
      serviceIdentifier,
      period,
    );
  }

  const elsewhere = sharedRow
    ? `. More of them may be among those to ${sharedRow.serviceIdentifier}, a host that serves several APIs`
    : "";
  return {
    ...(await standInTimeSeries(serviceIdentifier, period, ownRows)),
    reason: `${NO_CLOUD_ANSWER}${elsewhere}`,
  };
}

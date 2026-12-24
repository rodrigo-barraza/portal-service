// ─── Daily Counts ───────────────────────────────────────────
// Requests per UTC day by outcome, summed the same way for every source.

import type {
  ApiUsageSummary,
  DailyUsage,
  TimeSeriesDataPoint,
} from "./UsageTypes.ts";

export interface OutcomeCounts {
  requests: number;
  errors: number;
  /** Requests whose outcome is not recorded. */
  unknown: number;
}

export type DailyCounts = Map<string, OutcomeCounts>;

export function addToDay(
  days: DailyCounts,
  date: string,
  { requests, errors, unknown }: OutcomeCounts,
): void {
  const day = days.get(date) ?? { requests: 0, errors: 0, unknown: 0 };
  day.requests += requests;
  day.errors += errors;
  day.unknown += unknown;
  days.set(date, day);
}

/**
 * Oldest first. `partialFirstDay` is the day the period starts in, for a
 * source counted from that moment on; one that keeps whole days has none.
 */
export function toTimeSeries(
  days: DailyCounts,
  partialFirstDay: string | null,
  nowMs: number = Date.now(),
): TimeSeriesDataPoint[] {
  const today = new Date(nowMs).toISOString().slice(0, 10);
  return [...days]
    .sort(([first], [second]) => first.localeCompare(second))
    .map(([date, { requests, errors, unknown }]) => ({
      date,
      requests,
      successRequests: requests - errors - unknown,
      errorRequests: errors,
      unknownRequests: unknown,
      partial: date === today || date === partialFirstDay,
    }));
}

/** Several APIs' series as one. */
export function addSeriesUp(
  all: TimeSeriesDataPoint[][],
): TimeSeriesDataPoint[] {
  const days: DailyCounts = new Map();
  const partialDays = new Set<string>();
  for (const day of all.flat()) {
    addToDay(days, day.date, {
      requests: day.requests,
      errors: day.errorRequests,
      unknown: day.unknownRequests,
    });
    if (day.partial) partialDays.add(day.date);
  }
  return toTimeSeries(days, null).map((day) => ({
    ...day,
    partial: partialDays.has(day.date),
  }));
}

type UsageTotals = Pick<
  ApiUsageSummary,
  | "totalRequests"
  | "successRequests"
  | "errorRequests"
  | "unknownRequests"
  | "errorRate"
  | "dailySeries"
>;

/** An API's figures over the whole period. */
export function summarizeDays(
  days: DailyCounts,
  partialFirstDay: string | null,
): UsageTotals {
  const total: OutcomeCounts = { requests: 0, errors: 0, unknown: 0 };
  for (const day of days.values()) {
    total.requests += day.requests;
    total.errors += day.errors;
    total.unknown += day.unknown;
  }
  const recorded = total.requests - total.unknown;

  return {
    totalRequests: total.requests,
    successRequests: recorded - total.errors,
    errorRequests: total.errors,
    unknownRequests: total.unknown,
    errorRate: recorded > 0 ? total.errors / recorded : null,
    dailySeries: toTimeSeries(days, partialFirstDay).map(
      ({ date, requests, errorRequests, partial }): DailyUsage => ({
        date,
        requests,
        errorRequests,
        partial,
      }),
    ),
  };
}

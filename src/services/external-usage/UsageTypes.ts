// ─── External API Usage Types ───────────────────────────────

/** One UTC day of an API. */
export interface DailyUsage {
  date: string;
  requests: number;
  errorRequests: number;
  /** The day isn't (or wasn't) counted from start to end: today, and the day the period starts in. */
  partial: boolean;
}

export interface TimeSeriesDataPoint extends DailyUsage {
  successRequests: number;
  unknownRequests: number;
}

export interface ApiUsageSummary {
  serviceIdentifier: string;
  displayName: string;
  category: string;
  consumer: string;
  documentationUrl: string;
  /** "cloud": Google's Cloud Monitoring; "local": our own records. */
  source: "cloud" | "local";
  totalRequests: number;
  successRequests: number;
  errorRequests: number;
  /** Calls whose outcome is not recorded (still running, or cut off). */
  unknownRequests: number;
  /** Errors among the calls whose outcome is recorded; null when there are none. */
  errorRate: number | null;
  /** Summed estimated spend; absent where no call has a recorded price. */
  estimatedCost?: number;
  /**
   * Only for APIs whose spend is tracked. False when `estimatedCost` leaves
   * calls out, whatever became of them, and is then the least they cost.
   */
  costKnown?: boolean;
  /** Beside `costKnown`: how many of the calls `estimatedCost` covers. */
  pricedRequests?: number;
  dailySeries: DailyUsage[];
}

export interface CloudUsageTimeSeriesResponse {
  serviceIdentifier: string;
  displayName: string;
  /**
   * Whose count the series is, as in ApiUsageSummary. "local-shared" is our
   * own count of all calls to a host this API shares with others.
   */
  source: ApiUsageSummary["source"] | "local-shared";
  /** Why the series isn't what the API's card counts, in words for the page. */
  reason?: string;
  series: TimeSeriesDataPoint[];
  period: string;
  fetchedAt: string;
}

/** Cloud Monitoring's name among the sources. */
export const CLOUD_MONITORING_SOURCE = "google-cloud-monitoring";

/** Whether one source of the figures could be read, and why not. */
export interface UsageCoverage {
  source: typeof CLOUD_MONITORING_SOURCE | "prism-service" | "tools-service";
  /** The Google Cloud project, for Cloud Monitoring. */
  project: string | null;
  ok: boolean;
  reason: string | null;
}

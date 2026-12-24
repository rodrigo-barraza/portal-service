import { describe, expect, it } from "vitest";
import GoogleCloudUsageService, {
  cloudFailureWords,
  summarizeTimeSeries,
} from "../GoogleCloudUsageService.ts";
import {
  EXCLUDED_INFRASTRUCTURE_SERVICES,
  KNOWN_API_METADATA,
  prettifyServiceIdentifier,
  resolveApiMetadata,
} from "../external-usage/GoogleApiCatalog.ts";

describe("GoogleCloudUsageService metadata", () => {
  it("uses the full Cloud Monitoring labels for Maps Platform backends", () => {
    // Monitoring reports "geocoding-backend.googleapis.com", not
    // "geocoding-backend" — the bare names silently matched nothing.
    expect(
      KNOWN_API_METADATA["geocoding-backend.googleapis.com"],
    ).toBeDefined();
    expect(
      KNOWN_API_METADATA["static-maps-backend.googleapis.com"],
    ).toBeDefined();
    expect(KNOWN_API_METADATA["geocoding-backend"]).toBeUndefined();
    expect(KNOWN_API_METADATA["static-maps-backend"]).toBeUndefined();
  });

  it("tracks the Gemini API", () => {
    expect(
      KNOWN_API_METADATA["generativelanguage.googleapis.com"]?.displayName,
    ).toBe("Gemini API");
  });

  it("resolves known services to their curated metadata", () => {
    const metadata = resolveApiMetadata("pollen.googleapis.com");
    expect(metadata.displayName).toBe("Pollen API");
    expect(metadata.category).toBe("Environmental");
    expect(metadata.consumer).toBe("tools-service");
  });

  it("derives a readable fallback for unknown services instead of hiding them", () => {
    const metadata = resolveApiMetadata("timezone-backend.googleapis.com");
    expect(metadata.displayName).toBe("Timezone Backend");
    expect(metadata.category).toBe("Other");
    expect(metadata.documentationUrl).toContain(
      "timezone-backend.googleapis.com",
    );
  });

  it("never excludes a service that also has curated metadata", () => {
    for (const serviceIdentifier of Object.keys(KNOWN_API_METADATA)) {
      expect(EXCLUDED_INFRASTRUCTURE_SERVICES.has(serviceIdentifier)).toBe(
        false,
      );
    }
  });
});

describe("GoogleCloudUsageService.isValidServiceIdentifier", () => {
  it("accepts real service identifiers", () => {
    expect(
      GoogleCloudUsageService.isValidServiceIdentifier("places.googleapis.com"),
    ).toBe(true);
    expect(
      GoogleCloudUsageService.isValidServiceIdentifier(
        "geocoding-backend.googleapis.com",
      ),
    ).toBe(true);
  });

  it("rejects monitoring-filter injection attempts", () => {
    expect(GoogleCloudUsageService.isValidServiceIdentifier("")).toBe(false);
    expect(
      GoogleCloudUsageService.isValidServiceIdentifier('x" OR metric.type = "'),
    ).toBe(false);
    expect(
      GoogleCloudUsageService.isValidServiceIdentifier("UPPER.googleapis.com"),
    ).toBe(false);
  });
});

describe("summarizeTimeSeries", () => {
  const series = (
    service: string,
    codeClass: string | undefined,
    points: Array<[string, number]>,
  ) => ({
    resource: { labels: { service } },
    metric: {
      labels: Object.fromEntries(
        codeClass ? [["response_code_class", codeClass]] : [],
      ),
    },
    points: points.map(([endTime, requests]) => ({
      interval: { endTime: { seconds: Date.parse(endTime) / 1000 } },
      value: { int64Value: requests },
    })),
  });

  it("adds a service's response classes up and keeps an outcome nobody recorded apart", () => {
    const [gemini, ...others] = summarizeTimeSeries(
      [
        series("generativelanguage.googleapis.com", "2xx", [
          ["2025-06-02T10:00:00Z", 6],
          ["2025-06-01T10:00:00Z", 2],
        ]),
        series("generativelanguage.googleapis.com", "4xx", [
          ["2025-06-02T11:00:00Z", 1],
        ]),
        series("generativelanguage.googleapis.com", "5xx", [
          ["2025-06-02T12:00:00Z", 1],
        ]),
        series("generativelanguage.googleapis.com", undefined, [
          ["2025-06-02T12:00:00Z", 2],
        ]),
      ],
      "2025-06-01",
    );
    expect(others).toEqual([]);
    expect(gemini).toMatchObject({
      displayName: "Gemini API",
      source: "cloud",
      totalRequests: 12,
      successRequests: 8,
      errorRequests: 2,
      unknownRequests: 2,
      errorRate: 0.2,
      dailySeries: [
        { date: "2025-06-01", requests: 2, errorRequests: 0, partial: true },
        { date: "2025-06-02", requests: 10, errorRequests: 2, partial: false },
      ],
    });
  });

  it("leaves out the console's own traffic and services nobody called", () => {
    expect(
      summarizeTimeSeries(
        [
          series("monitoring.googleapis.com", "2xx", [
            ["2025-06-02T10:00:00Z", 6],
          ]),
          series("places.googleapis.com", "2xx", [["2025-06-02T10:00:00Z", 0]]),
        ],
        "2025-06-01",
      ),
    ).toEqual([]);
  });
});

describe("cloudFailureWords", () => {
  it("says what to do about a missing role, and never repeats the raw error", () => {
    expect(
      cloudFailureWords(
        Object.assign(new Error("7 PERMISSION_DENIED: secret"), { code: 7 }),
      ),
    ).toMatch(/Monitoring Viewer role/);
    expect(
      cloudFailureWords(
        Object.assign(
          new Error("7 PERMISSION_DENIED: requires billing to be enabled"),
          { code: 7 },
        ),
      ),
    ).toMatch(/^Billing is off/);
    expect(cloudFailureWords(new Error("credentials at /secret/path"))).toBe(
      "Cloud Monitoring's figures can't be read",
    );
  });
});

describe("prettifyServiceIdentifier", () => {
  it("strips the googleapis suffix and title-cases the rest", () => {
    expect(prettifyServiceIdentifier("generativelanguage.googleapis.com")).toBe(
      "Generativelanguage",
    );
    expect(
      prettifyServiceIdentifier("static-maps-backend.googleapis.com"),
    ).toBe("Static Maps Backend");
  });
});

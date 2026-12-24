// ─── Usage merge ────────────────────────────────────────────
// Google's calls are counted once: from Cloud Monitoring where it could be
// read, from our own records where it couldn't.

import { describe, expect, it } from "vitest";
import type { CloudProjectAnswer } from "../../GoogleCloudUsageService.ts";
import {
  googleCoverage,
  isCountedLocally,
  mergeGoogleUsage,
} from "../UsageMerge.ts";
import type { ApiUsageSummary } from "../UsageTypes.ts";

function row(
  serviceIdentifier: string,
  source: "cloud" | "local",
  extra: Partial<ApiUsageSummary> = {},
): ApiUsageSummary {
  return {
    serviceIdentifier,
    displayName: serviceIdentifier,
    category: "Other",
    consumer: "tools-service",
    documentationUrl: "",
    source,
    totalRequests: 5,
    successRequests: 5,
    errorRequests: 0,
    unknownRequests: 0,
    errorRate: 0,
    dailySeries: [],
    ...extra,
  };
}

const project = (
  projectId: string,
  ok: boolean,
  holdsApiKeys: boolean,
): CloudProjectAnswer => ({
  projectId,
  ok,
  holdsApiKeys,
  reason: ok ? null : "Cloud Monitoring can't be reached",
});

const OWN_GOOGLE = [
  row("llm:google", "local", { estimatedCost: 60, costKnown: false }),
  row("maps.googleapis.com", "local"),
  row("pollen.googleapis.com", "local"),
];
const ids = (rows: ApiUsageSummary[]) =>
  rows.map((service) => `${service.source} ${service.serviceIdentifier}`);

describe("mergeGoogleUsage", () => {
  it("counts our own records where the project holding the keys wasn't read", () => {
    const cloud = {
      services: [],
      projects: [project("keys", false, true), project("own", true, false)],
    };
    expect(ids(mergeGoogleUsage(cloud, OWN_GOOGLE))).toEqual([
      "local llm:google",
      "local maps.googleapis.com",
      "local pollen.googleapis.com",
    ]);
  });

  it("counts our own records when Cloud Monitoring gave no answer at all", () => {
    expect(mergeGoogleUsage(null, OWN_GOOGLE)).toHaveLength(3);
  });

  it("leaves our own records out once the keys' project is read, even where it reports nothing", () => {
    const cloud = {
      services: [row("pollen.googleapis.com", "cloud")],
      projects: [project("keys", true, true), project("own", false, false)],
    };
    expect(ids(mergeGoogleUsage(cloud, OWN_GOOGLE))).toEqual([
      "cloud pollen.googleapis.com",
    ]);
  });

  it("never counts an API twice when another project reports it, under either name", () => {
    const cloud = {
      services: [
        row("generativelanguage.googleapis.com", "cloud"),
        row("geocoding-backend.googleapis.com", "cloud"),
      ],
      projects: [project("keys", false, true), project("own", true, false)],
    };
    expect(ids(mergeGoogleUsage(cloud, OWN_GOOGLE))).toEqual([
      "cloud generativelanguage.googleapis.com",
      "cloud geocoding-backend.googleapis.com",
      "local pollen.googleapis.com",
    ]);
  });

  it("gives Cloud Monitoring's Gemini row the spend our own records know", () => {
    const cloud = {
      services: [
        row("generativelanguage.googleapis.com", "cloud", {
          totalRequests: 900,
        }),
      ],
      projects: [project("keys", true, true)],
    };
    expect(mergeGoogleUsage(cloud, OWN_GOOGLE)).toEqual([
      expect.objectContaining({
        totalRequests: 900,
        estimatedCost: 60,
        costKnown: false,
      }),
    ]);
  });
});

describe("isCountedLocally", () => {
  it("chooses the source a card's own chart is read from", () => {
    const unread = {
      services: [row("pollen.googleapis.com", "cloud")],
      projects: [project("keys", false, true), project("own", true, false)],
    };
    expect(isCountedLocally("maps.googleapis.com", unread)).toBe(true);
    expect(isCountedLocally("pollen.googleapis.com", unread)).toBe(false);
  });
});

describe("googleCoverage", () => {
  it("says per project what wasn't read, and what stands in for it", () => {
    const cloud = {
      services: [],
      projects: [
        project("keys", false, true),
        project("own", false, false),
        project("read", true, true),
      ],
    };
    const source = "google-cloud-monitoring";
    expect(googleCoverage(cloud, null, OWN_GOOGLE)).toEqual([
      {
        source,
        project: "keys",
        ok: false,
        reason:
          "Cloud Monitoring can't be reached. Our own records are counted instead",
      },
      {
        source,
        project: "own",
        ok: false,
        reason: "Cloud Monitoring can't be reached",
      },
      { source, project: "read", ok: true, reason: null },
    ]);
  });

  it("doesn't claim our own records stand in when there are none", () => {
    expect(googleCoverage(null, "No answer", [])).toEqual([
      {
        source: "google-cloud-monitoring",
        project: null,
        ok: false,
        reason: "No answer",
      },
    ]);
  });
});

// ─── Usage merge ────────────────────────────────────────────
// Google's calls are counted once: each API from whichever of Cloud
// Monitoring and our own records counted more, and calls that are only
// known by a shared host never beside the APIs they may be of.

import { describe, expect, it } from "vitest";
import type { CloudProjectAnswer } from "../../GoogleCloudUsageService.ts";
import {
  googleCoverage,
  isShownFromCloud,
  mergeGoogleUsage,
  ownRowsFor,
  sharedRowFor,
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

const project = (projectId: string, ok: boolean): CloudProjectAnswer => ({
  projectId,
  ok,
  reason: ok ? null : "Cloud Monitoring can't be reached",
});

const OWN_GOOGLE = [
  row("llm:google", "local", {
    estimatedCost: 60,
    costKnown: true,
    pricedRequests: 5,
  }),
  row("maps.googleapis.com", "local"),
  row("pollen.googleapis.com", "local"),
];
const ids = (rows: ApiUsageSummary[]) =>
  rows.map((service) => `${service.source} ${service.serviceIdentifier}`);

describe("mergeGoogleUsage", () => {
  it("counts our own records where a project wasn't read", () => {
    const cloud = {
      services: [],
      projects: [project("keys", false), project("own", true)],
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

  it("takes Cloud Monitoring's row over our own, and keeps the calls no read project reports", () => {
    const cloud = {
      services: [row("pollen.googleapis.com", "cloud")],
      projects: [project("keys", true)],
    };
    expect(ids(mergeGoogleUsage(cloud, OWN_GOOGLE))).toEqual([
      "cloud pollen.googleapis.com",
      "local llm:google",
      "local maps.googleapis.com",
    ]);
  });

  it.each([
    "geocoding-backend",
    "directions-backend",
    "distance-matrix-backend",
    "places-backend",
    "timezone-backend",
  ])("never counts a Maps call twice: %s", (name) => {
    const cloud = {
      services: [
        row("generativelanguage.googleapis.com", "cloud"),
        row(`${name}.googleapis.com`, "cloud"),
      ],
      projects: [project("keys", false), project("own", true)],
    };
    expect(ids(mergeGoogleUsage(cloud, OWN_GOOGLE))).toEqual([
      "cloud generativelanguage.googleapis.com",
      `cloud ${name}.googleapis.com`,
      "local pollen.googleapis.com",
    ]);
  });

  /** The rows shown of [name, requests] on either side. */
  function shown(
    cloudCalls: Record<string, number>,
    ownCalls: Record<string, number>,
  ) {
    const rows = (calls: Record<string, number>, source: "cloud" | "local") =>
      Object.entries(calls).map(([name, totalRequests]) =>
        row(`${name}.googleapis.com`, source, { totalRequests }),
      );
    const cloud = {
      services: rows(cloudCalls, "cloud"),
      projects: [project("keys", false), project("own", true)],
    };
    return ids(mergeGoogleUsage(cloud, rows(ownCalls, "local"))).map((id) =>
      id.replace(".googleapis.com", ""),
    );
  }

  it("keeps every API that has a name of its own", () => {
    // No call was recorded at the host they could share
    expect(shown({ customsearch: 50 }, { youtube: 40 })).toEqual([
      "cloud customsearch",
      "local youtube",
    ]);
    expect(
      shown({ customsearch: 50, youtube: 3 }, { youtube: 40, drive: 1 }),
    ).toEqual(["cloud customsearch", "local youtube", "local drive"]);
  });

  it("weighs calls of a shared host against what they may be, and nothing else", () => {
    // The 5 may be searches; YouTube's 40 at its own host are not
    expect(shown({ customsearch: 50 }, { youtube: 40, www: 5 })).toEqual([
      "cloud customsearch",
      "local youtube",
    ]);
    expect(shown({ customsearch: 50 }, { youtube: 40, www: 60 })).toEqual([
      "local youtube",
      "local www",
    ]);
    // Cloud Monitoring's 30 are the 10 at one host and 20 of the other's
    expect(shown({ youtube: 30 }, { youtube: 10, www: 25 })).toEqual([
      "local youtube",
      "local www",
    ]);
    expect(shown({ youtube: 40 }, { youtube: 10, www: 25 })).toEqual([
      "cloud youtube",
    ]);
  });

  it("takes the source that counted more for all that is behind a host", () => {
    // 90 of the 100 calls went through a project Google wouldn't report
    const cloud = {
      services: [
        row("geocoding-backend.googleapis.com", "cloud", { totalRequests: 7 }),
        row("static-maps-backend.googleapis.com", "cloud", {
          totalRequests: 3,
        }),
        row("youtube.googleapis.com", "cloud", { totalRequests: 30 }),
        row("customsearch.googleapis.com", "cloud", { totalRequests: 25 }),
      ],
      projects: [project("keys", false), project("own", true)],
    };
    const own = [
      row("maps.googleapis.com", "local", { totalRequests: 100 }),
      row("www.googleapis.com", "local", { totalRequests: 40 }),
    ];
    expect(ids(mergeGoogleUsage(cloud, own))).toEqual([
      "cloud youtube.googleapis.com",
      "cloud customsearch.googleapis.com",
      "local maps.googleapis.com",
    ]);
  });

  it("says of how many of Google's calls the spend is known", () => {
    const gemini = (totalRequests: number) => ({
      services: [
        row("generativelanguage.googleapis.com", "cloud", { totalRequests }),
      ],
      projects: [project("keys", true)],
    });
    expect(mergeGoogleUsage(gemini(900), OWN_GOOGLE)[0]).toMatchObject({
      serviceIdentifier: "generativelanguage.googleapis.com",
      totalRequests: 900,
      estimatedCost: 60,
      costKnown: false,
      pricedRequests: 5,
    });
    expect(mergeGoogleUsage(gemini(5), OWN_GOOGLE)[0]).toMatchObject({
      source: "cloud",
      costKnown: true,
      pricedRequests: 5,
    });
    const [unpriced] = mergeGoogleUsage(gemini(900), []);
    expect(unpriced).toMatchObject({ costKnown: false, pricedRequests: 0 });
    expect(unpriced.estimatedCost).toBeUndefined();
  });
});

describe("a card's own chart", () => {
  const cloud = {
    services: [
      row("pollen.googleapis.com", "cloud"),
      row("places.googleapis.com", "cloud", { totalRequests: 1 }),
      row("geocoding-backend.googleapis.com", "cloud", { totalRequests: 1 }),
    ],
    projects: [project("own", true)],
  };
  const own = [...OWN_GOOGLE, row("places.googleapis.com", "local")];

  it("is read where the card was counted", () => {
    expect(isShownFromCloud("pollen.googleapis.com", cloud, own)).toBe(true);
    expect(isShownFromCloud("places.googleapis.com", cloud, own)).toBe(false);
    expect(isShownFromCloud("maps.googleapis.com", cloud, own)).toBe(false);
    expect(isShownFromCloud("pollen.googleapis.com", null, own)).toBe(false);
  });

  it("follows the card's name where the choice has turned since", () => {
    expect(
      isShownFromCloud("geocoding-backend.googleapis.com", cloud, own),
    ).toBe(true);
  });

  it("has our records of the same calls to fall back on", () => {
    const named = (name: string) => ids(ownRowsFor(name, own));
    expect(named("places.googleapis.com")).toEqual([
      "local places.googleapis.com",
    ]);
    expect(named("generativelanguage.googleapis.com")).toEqual([
      "local llm:google",
    ]);
    expect(named("airquality.googleapis.com")).toEqual([]);
  });

  it("knows a host's calls from an API's own", () => {
    expect(ownRowsFor("geocoding-backend.googleapis.com", own)).toEqual([]);
    const shared = (name: string) =>
      sharedRowFor(name, own)?.serviceIdentifier ?? null;
    expect(shared("geocoding-backend.googleapis.com")).toBe(
      "maps.googleapis.com",
    );
    expect(shared("maps.googleapis.com")).toBeNull();
    expect(shared("youtube.googleapis.com")).toBeNull();
    expect(shared("pollen.googleapis.com")).toBeNull();
  });
});

describe("googleCoverage", () => {
  it("says per project what wasn't read, and what stands in for it", () => {
    const cloud = {
      services: [],
      projects: [project("unread", false), project("read", true)],
    };
    const source = "google-cloud-monitoring";
    expect(googleCoverage(cloud, null, OWN_GOOGLE)).toEqual([
      {
        source,
        project: "unread",
        ok: false,
        reason:
          "Cloud Monitoring can't be reached. Google's counts are partial without it, so our own records are shown where they counted more",
      },
      { source, project: "read", ok: true, reason: null },
    ]);
    const unread = { services: [], projects: [project("unread", false)] };
    expect(googleCoverage(unread, null, OWN_GOOGLE)[0].reason).toBe(
      "Cloud Monitoring can't be reached. Our own records are counted instead",
    );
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

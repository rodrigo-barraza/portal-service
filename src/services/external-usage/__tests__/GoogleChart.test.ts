// ─── A Google card's chart ──────────────────────────────────
// Read from the source its card is counted from, and never empty because
// a query failed.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const DAY = new Date(Date.now() - 2 * 86_400_000).toISOString().slice(0, 10);

const state = vi.hoisted(() => ({
  /** Project → service → requests; a project that isn't there refuses. */
  cloud: {} as Record<string, Record<string, number>>,
  /** Projects that refuse a query about one service. */
  detailRefusedBy: [] as string[],
  own: {} as Record<string, number>,
  geminiCalls: 0,
}));

vi.mock("@google-cloud/monitoring", () => ({
  MetricServiceClient: class {
    projectPath = (projectId: string) => projectId;
    close = async () => {};
    listTimeSeries = async (query: { name: string; filter: string }) => {
      const wanted = /labels\.service = "([^"]+)"/.exec(query.filter)?.[1];
      const services = state.cloud[query.name];
      if (!services || (wanted && state.detailRefusedBy.includes(query.name)))
        throw Object.assign(new Error("PERMISSION_DENIED"), { code: 7 });
      return [
        Object.entries(services)
          .filter(([service]) => !wanted || service === wanted)
          .map(([service, requests]) => ({
            resource: { labels: { service } },
            metric: { labels: { response_code_class: "2xx" } },
            points: [
              {
                interval: { endTime: { seconds: Date.parse(DAY) / 1000 } },
                value: { int64Value: requests },
              },
            ],
          })),
      ];
    };
  },
}));

vi.mock("../../../config.ts", () => ({
  PRISM_MONGO_DB_NAME: "prism",
  TOOLS_MONGO_DB_NAME: "tools",
  GOOGLE_ANALYTICS_CREDENTIALS: Buffer.from(
    JSON.stringify({
      client_email: "portal@example.com",
      private_key: "none",
      project_id: "own",
    }),
  ).toString("base64"),
  GOOGLE_CLOUD_MONITORING_PROJECT_ID: "keys,own",
}));

const byHost = (query: { host?: { $in: string[] } }) =>
  Object.entries(state.own)
    .filter(([host]) => !query.host || query.host.$in.includes(host))
    .map(([host, requests]) => ({
      service: "tools-service",
      host,
      date: DAY,
      requests,
      errors: 0,
    }));

vi.mock("../../../wrappers/MongoWrapper.ts", () => ({
  default: {
    getDb: () => ({
      collection: () => ({
        find: (query: object) => ({ toArray: async () => byHost(query) }),
        aggregate: () => ({
          toArray: async () => [
            {
              _id: { provider: "google", day: DAY },
              requests: state.geminiCalls,
              errors: 0,
              unknown: 0,
              priced: state.geminiCalls,
              estimatedCost: 1,
            },
          ],
        }),
      }),
    }),
  },
}));

async function chart(service: string) {
  const { getGoogleTimeSeries } = await import("../GoogleChart.ts");
  const { displayName, source, reason, series } = await getGoogleTimeSeries(
    service,
    "30d",
  );
  return {
    displayName,
    source,
    requests: series.map((day) => day.requests),
    ...(reason ? { reason } : {}),
  };
}

beforeEach(() => {
  // Each answer is kept for minutes, so each test starts with new modules
  vi.resetModules();
  state.cloud = {
    keys: {
      "geocoding-backend.googleapis.com": 90,
      "generativelanguage.googleapis.com": 900,
    },
    own: { "geocoding-backend.googleapis.com": 10 },
  };
  state.detailRefusedBy = [];
  state.own = { "maps.googleapis.com": 80 };
  state.geminiCalls = 5;
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("getGoogleTimeSeries", () => {
  it("adds the projects of Cloud Monitoring up", async () => {
    expect(await chart("geocoding-backend.googleapis.com")).toEqual({
      displayName: "Geocoding API",
      source: "cloud",
      requests: [100],
    });
  });

  it.each([[["keys", "own"]], [["keys"]]])(
    "shows our own records when the query fails at %j",
    async (refusing) => {
      state.detailRefusedBy = refusing;
      expect(await chart("geocoding-backend.googleapis.com")).toEqual({
        displayName: "Google Maps APIs",
        source: "local-shared",
        requests: [80],
        reason: expect.stringContaining(
          "maps.googleapis.com, which serves several APIs",
        ),
      });
      expect(await chart("generativelanguage.googleapis.com")).toEqual({
        displayName: "Gemini API",
        source: "local",
        requests: [5],
        reason:
          "Cloud Monitoring gave no answer for this API, so these are the calls in our own records",
      });
    },
  );

  it("fails rather than show no calls when nothing stands in", async () => {
    state.detailRefusedBy = ["keys"];
    state.own = {};
    await expect(chart("geocoding-backend.googleapis.com")).rejects.toThrow();
    vi.resetModules();
    state.cloud = {};
    await expect(chart("geocoding-backend.googleapis.com")).rejects.toThrow();
  });

  it("reads our own records for a card that is counted from them", async () => {
    state.own = { "maps.googleapis.com": 500 };
    expect(await chart("maps.googleapis.com")).toMatchObject({
      source: "local",
      requests: [500],
    });
  });

  it("does without a project the card's figures were without too", async () => {
    state.cloud = { own: { "geocoding-backend.googleapis.com": 90 } };
    expect(await chart("geocoding-backend.googleapis.com")).toMatchObject({
      source: "cloud",
      requests: [90],
    });
  });

  it("never answers for one API with the calls of another", async () => {
    state.cloud = {
      own: {
        "customsearch.googleapis.com": 50,
        "youtube.googleapis.com": 60,
      },
    };
    state.detailRefusedBy = ["own"];
    state.own = { "www.googleapis.com": 30, "youtube.googleapis.com": 4 };
    // The host's 30 may be of it, YouTube's own 4 can't be
    expect(await chart("customsearch.googleapis.com")).toMatchObject({
      displayName: "YouTube, Search and Calendar APIs",
      source: "local-shared",
      requests: [30],
    });
    expect(await chart("youtube.googleapis.com")).toEqual({
      displayName: "YouTube Data API v3",
      source: "local",
      requests: [4],
      reason: expect.stringContaining("among those to www.googleapis.com"),
    });
  });

  it("fails where only a sibling has records", async () => {
    state.cloud = { own: { "customsearch.googleapis.com": 50 } };
    state.detailRefusedBy = ["own"];
    state.own = { "youtube.googleapis.com": 4 };
    await expect(chart("customsearch.googleapis.com")).rejects.toThrow();
  });

  it("adds up what one API is recorded under", async () => {
    state.cloud = {};
    state.own = { "generativelanguage.googleapis.com": 2 };
    expect(await chart("generativelanguage.googleapis.com")).toEqual({
      displayName: "Gemini API",
      source: "local",
      requests: [7],
    });
  });
});

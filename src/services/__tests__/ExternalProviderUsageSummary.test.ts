// ─── ExternalProviderUsageService summary ───────────────────────────
// Cloud Monitoring already counts every *.googleapis.com call, so our own
// count of the same traffic must never be mixed into the other rows. And a
// call or a price nobody recorded is said to be unknown.

import { describe, it, expect, vi } from "vitest";

const TOOLS_BUCKETS = [
  {
    service: "tools-service",
    host: "airquality.googleapis.com",
    date: "2099-01-01",
    requests: 88,
    errors: 1,
  },
  {
    service: "tools-service",
    host: "places.googleapis.com",
    date: "2099-01-01",
    requests: 40,
    errors: 0,
  },
  {
    service: "tools-service",
    host: "oauth2.googleapis.com",
    date: "2099-01-01",
    requests: 9,
    errors: 0,
  },
  {
    service: "tools-service",
    host: "api.spotify.com",
    date: "2099-01-01",
    requests: 12,
    errors: 2,
  },
  {
    service: "tools-service",
    host: "accounts.spotify.com",
    date: "2099-01-01",
    requests: 3,
    errors: 0,
  },
];

const DAY_AGO = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
const LLM_ROLLUPS = [
  {
    _id: { provider: "google", day: DAY_AGO },
    requests: 10,
    errors: 0,
    unknown: 0,
    unpriced: 0,
    estimatedCost: 1.5,
  },
  {
    _id: { provider: "anthropic", day: DAY_AGO },
    requests: 8,
    errors: 1,
    unknown: 4,
    unpriced: 2,
    estimatedCost: 0.25,
  },
  {
    _id: { provider: "moonshot", day: DAY_AGO },
    requests: 3,
    errors: 0,
    unknown: 3,
    unpriced: 0,
    estimatedCost: 0,
  },
  {
    _id: { provider: "ollama", day: DAY_AGO },
    requests: 50,
    errors: 0,
    unknown: 0,
    unpriced: 50,
    estimatedCost: 0,
  },
];
let isPrismReadable = true;

vi.mock("../../config.ts", () => ({
  PRISM_MONGO_DB_NAME: "prism",
  TOOLS_MONGO_DB_NAME: "tools",
}));

vi.mock("../../wrappers/MongoWrapper.ts", () => ({
  default: {
    getDb: (name: string) =>
      name === "tools"
        ? {
            collection: () => ({
              find: () => ({ toArray: async () => TOOLS_BUCKETS }),
            }),
          }
        : isPrismReadable
          ? {
              collection: () => ({
                aggregate: () => ({ toArray: async () => LLM_ROLLUPS }),
              }),
            }
          : null,
  },
}));

const { default: ExternalProviderUsageService } =
  await import("../ExternalProviderUsageService.ts");

async function read(period: string) {
  const summary = await ExternalProviderUsageService.getSummary(period);
  const byId = (identifier: string) =>
    [...summary.services, ...summary.googleServices].find(
      (service) => service.serviceIdentifier === identifier,
    );
  return { summary, byId };
}

describe("ExternalProviderUsageService.getSummary", () => {
  it("keeps Google's APIs apart from every other one", async () => {
    const { summary, byId } = await read("30d");
    expect(
      summary.services.map((service) => service.serviceIdentifier).sort(),
    ).toEqual(["api.spotify.com", "llm:anthropic", "llm:moonshot"]);
    expect(
      summary.googleServices.map((service) => service.serviceIdentifier).sort(),
    ).toEqual([
      "airquality.googleapis.com",
      "llm:google",
      "places.googleapis.com",
    ]);
    expect(byId("api.spotify.com")).toMatchObject({
      totalRequests: 15,
      errorRequests: 2,
      source: "local",
    });
  });

  it("counts a call whose outcome isn't recorded as neither a success nor an error", async () => {
    const { byId } = await read("30d");
    expect(byId("llm:anthropic")).toMatchObject({
      totalRequests: 8,
      successRequests: 3,
      errorRequests: 1,
      unknownRequests: 4,
      errorRate: 0.25,
    });
    expect(byId("llm:moonshot")).toMatchObject({
      successRequests: 0,
      unknownRequests: 3,
      errorRate: null,
    });
  });

  it("says when a price is missing, and only where spend is tracked", async () => {
    const { byId } = await read("30d");
    expect(byId("llm:google")).toMatchObject({
      estimatedCost: 1.5,
      costKnown: true,
      pricedRequests: 10,
    });
    expect(byId("llm:anthropic")).toMatchObject({
      estimatedCost: 0.25,
      costKnown: false,
      pricedRequests: 6,
    });
    expect(byId("api.spotify.com")).not.toHaveProperty("costKnown");
  });

  it("still answers, and says which records it couldn't read", async () => {
    isPrismReadable = false;
    const { summary } = await read("7d");
    isPrismReadable = true;
    expect(
      summary.services.map((service) => service.serviceIdentifier),
    ).toEqual(["api.spotify.com"]);
    expect(summary.unreachableSources).toEqual(["prism (prism)"]);
    expect(summary.coverage).toEqual([
      {
        source: "prism-service",
        project: null,
        ok: false,
        reason: "The records of prism-service can't be read",
      },
      { source: "tools-service", project: null, ok: true, reason: null },
    ]);
  });
});

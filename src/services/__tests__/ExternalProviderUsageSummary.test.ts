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

const DAY_AGO = new Date(Date.now() - 86_400_000).toISOString();

/** Requests as prism logs them; without a price where it couldn't tell one. */
function requests(
  provider: string,
  count: number,
  success: boolean | null,
  estimatedCost?: number | null,
) {
  return Array.from({ length: count }, () => ({
    provider,
    createdAt: DAY_AGO,
    success,
    ...(estimatedCost === undefined ? {} : { estimatedCost }),
  }));
}

const PRISM_REQUESTS = [
  ...requests("google", 6, true, 0.25),
  ...requests("google", 1, true, 0),
  ...requests("google", 3, null),
  ...requests("anthropic", 1, true, 0.25),
  ...requests("anthropic", 2, true, null),
  ...requests("anthropic", 1, false),
  ...requests("anthropic", 4, null),
  ...requests("moonshot", 3, null),
  ...requests("openai", 2, true, 0),
  ...requests("elevenlabs", 1, true, 0.5),
  ...requests("elevenlabs", 1, false, 0.25),
  ...requests("ollama", 50, true, null),
];

/** What Mongo makes of an expression, for the operators the rollup uses. */
function evaluate(expression: unknown, document: object): unknown {
  if (typeof expression === "string" && expression.startsWith("$"))
    return (document as Record<string, unknown>)[expression.slice(1)];
  if (Array.isArray(expression))
    return expression.map((item) => evaluate(item, document));
  if (expression === null || typeof expression !== "object") return expression;
  const [[operator, operands]] = Object.entries(expression);
  const value = evaluate(operands, document) as never;
  switch (operator) {
    case "$cond":
      return value[0] ? value[1] : value[2];
    case "$eq":
      return value[0] === value[1];
    case "$in":
      return (value[1] as unknown[]).includes(value[0]);
    case "$isNumber":
      return typeof value === "number";
    case "$toString":
      return String(value);
    case "$substrCP":
      return String(value[0]).slice(value[1], value[1] + value[2]);
    default:
      throw new Error(`This Mongo doesn't know ${operator}`);
  }
}

type Rollup = Record<string, number> & { _id: Record<string, unknown> };

function group({
  _id: key,
  ...sums
}: { _id: object } & Record<string, { $sum: unknown }>): Rollup[] {
  const groups = new Map<string, Rollup>();
  for (const request of PRISM_REQUESTS) {
    const _id = Object.fromEntries(
      Object.entries(key).map(([name, value]) => [
        name,
        evaluate(value, request),
      ]),
    );
    const id = JSON.stringify(_id);
    const rollup = groups.get(id) ?? ({ _id } as Rollup);
    for (const [name, { $sum }] of Object.entries(sums)) {
      const added = evaluate($sum, request);
      rollup[name] =
        (rollup[name] ?? 0) + (typeof added === "number" ? added : 0);
    }
    groups.set(id, rollup);
  }
  return [...groups.values()];
}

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
                aggregate: ([, { $group }]: [
                  object,
                  { $group: Parameters<typeof group>[0] },
                ]) => ({ toArray: async () => group($group) }),
              }),
            }
          : null,
  },
}));

const { default: ExternalProviderUsageService } =
  await import("../ExternalProviderUsageService.ts");
const { mergeGoogleUsage } = await import("../external-usage/UsageMerge.ts");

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
    ).toEqual([
      "api.spotify.com",
      "llm:anthropic",
      "llm:elevenlabs",
      "llm:moonshot",
      "llm:openai",
    ]);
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

  it("counts as priced what has a price, also of 0, whatever became of the call", async () => {
    const { byId } = await read("30d");
    expect(byId("llm:google")).toMatchObject({
      totalRequests: 10,
      estimatedCost: 1.5,
      costKnown: false,
      pricedRequests: 7,
    });
    expect(byId("llm:anthropic")).toMatchObject({
      estimatedCost: 0.25,
      costKnown: false,
      pricedRequests: 1,
    });
    expect(byId("llm:openai")).toMatchObject({
      estimatedCost: 0,
      costKnown: true,
      pricedRequests: 2,
    });
    expect(byId("llm:elevenlabs")).toMatchObject({
      estimatedCost: 0.75,
      costKnown: true,
      pricedRequests: 2,
    });
    expect(byId("api.spotify.com")).not.toHaveProperty("costKnown");
  });

  it("knows no spend of calls that all have yet to end", async () => {
    const { byId } = await read("30d");
    const moonshot = byId("llm:moonshot")!;
    expect(moonshot).toMatchObject({ costKnown: false, pricedRequests: 0 });
    expect(moonshot.estimatedCost).toBeUndefined();
  });

  it("gives Cloud Monitoring's Gemini row the same count of priced calls", async () => {
    const { summary, byId } = await read("30d");
    const services = [
      {
        ...byId("llm:google")!,
        serviceIdentifier: "generativelanguage.googleapis.com",
        source: "cloud" as const,
      },
    ];
    const merged = mergeGoogleUsage(
      { services, projects: [] },
      summary.googleServices,
    );
    expect(merged[0]).toMatchObject({
      source: "cloud",
      totalRequests: 10,
      costKnown: false,
      pricedRequests: 7,
    });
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

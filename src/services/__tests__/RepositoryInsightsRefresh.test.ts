// ─── Repository insights on a budget ────────────────────────
// GitHub gives this address 60 calls an hour without a token. What is
// asked for, how often, and what survives when GitHub refuses.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { initializeRegistry } from "../../config.ts";

const documents = vi.hoisted(() => new Map<string, unknown>());

vi.mock("../../wrappers/MongoWrapper.ts", () => ({
  default: {
    getDb: () => ({
      collection: () => ({
        find: () => ({
          toArray: async () => structuredClone([...documents.values()]),
        }),
        bulkWrite: async (
          operations: Array<{
            replaceOne?: { replacement: { _id: string } };
            deleteMany?: { filter: { _id: { $in: string[] } } };
          }>,
        ) => {
          for (const { replaceOne, deleteMany } of operations) {
            if (replaceOne)
              documents.set(
                replaceOne.replacement._id,
                structuredClone(replaceOne.replacement),
              );
            for (const id of deleteMany?.filter._id.$in ?? [])
              documents.delete(id);
          }
        },
      }),
    }),
  },
}));

const HOUR = 3_600_000;

interface FakeRepository {
  size: number;
  pushed_at: string;
}

const github = {
  repositories: new Map<string, FakeRepository>(),
  refuses: false,
  calls: [] as string[],
};

function rateLimited(): Response {
  return new Response("{}", {
    status: 403,
    headers: {
      "x-ratelimit-remaining": "0",
      "x-ratelimit-reset": String(Math.floor((Date.now() + HOUR) / 1000)),
    },
  });
}

async function answer(input: unknown): Promise<Response> {
  const url = new URL(String(input));
  github.calls.push(url.pathname);
  if (github.refuses) return rateLimited();
  if (url.pathname === "/users/owner/repos") {
    const page = Number(url.searchParams.get("page"));
    return Response.json(
      [...github.repositories]
        .slice((page - 1) * 100, page * 100)
        .map(([name, repository]) => ({
          full_name: `owner/${name}`,
          ...repository,
        })),
    );
  }
  return Response.json({ TypeScript: 900, CSS: 100 });
}

// The GitHub client takes hold of `fetch` as it is imported, so the fake
// must be in place first, or the real GitHub gets these calls.
vi.stubGlobal("fetch", answer);
const { default: RepositoryInsightsService } =
  await import("../RepositoryInsightsService.ts");
const { GitHubClient } = await import("../../wrappers/GitHubClient.ts");

function languageCalls(): number {
  return github.calls.filter((path) => path.endsWith("/languages")).length;
}

function register(names: string[]) {
  initializeRegistry({
    projects: names.map((name) => ({
      id: name.toLowerCase(),
      label: name,
      repo: `https://github.com/owner/${name}`,
    })),
    infrastructure: [],
    devices: [],
  });
}

function publish(count: number): string[] {
  const names = Array.from({ length: count }, (_, index) => `repo-${index}`);
  for (const name of names)
    github.repositories.set(name, {
      size: 10,
      pushed_at: "2026-12-01T00:00:00Z",
    });
  return names;
}

/** The refresh an answer leaves running behind it. */
async function backgroundWork() {
  await vi.waitFor(() => new Promise((resolve) => setTimeout(resolve, 30)));
}

beforeEach(() => {
  documents.clear();
  github.repositories.clear();
  github.refuses = false;
  github.calls = [];
  RepositoryInsightsService._resetForTests();
  GitHubClient._resetRateLimitForTests();
});

afterEach(() => {
  vi.useRealTimers();
});

function passTime(milliseconds: number) {
  vi.useFakeTimers({ now: Date.now() + milliseconds, toFake: ["Date"] });
}

describe("sizes", () => {
  it("measures every public repository with one call, and leaves private ones out", async () => {
    publish(3);
    register(["Repo-0", "repo-1", "repo-2", "private-repo"]);
    const answered = await RepositoryInsightsService.getAllRepoSizes();
    expect(github.calls).toEqual(["/users/owner/repos"]);
    expect(answered).toMatchObject({
      measured: 3,
      total: 4,
      sizes: { "repo-0": { sizeKB: 10, sizeBytes: 10_240 } },
    });
    expect(answered.sizes["private-repo"]).toBeUndefined();
    expect(Date.parse(answered.fetchedAt!)).not.toBeNaN();

    await RepositoryInsightsService.getAllRepoSizes();
    await RepositoryInsightsService.getRepoSize("Owner/Repo-1");
    expect(github.calls).toHaveLength(1);
  });

  it("follows the pages", async () => {
    const names = publish(130);
    register(names);
    const { measured } = await RepositoryInsightsService.getAllRepoSizes();
    expect(measured).toBe(130);
    expect(github.calls).toHaveLength(2);
  });

  it("keeps the last good answer when GitHub refuses, also after a restart", async () => {
    register(publish(2));
    const good = await RepositoryInsightsService.getAllRepoSizes();

    github.refuses = true;
    passTime(HOUR);
    expect(await RepositoryInsightsService.getAllRepoSizes()).toEqual(good);
    RepositoryInsightsService._resetForTests();
    expect(await RepositoryInsightsService.getAllRepoSizes()).toEqual(good);
    // One refusal is enough to stop asking until the quota is back
    expect(github.calls).toHaveLength(2);
  });

  it("says nothing was ever measured rather than a time", async () => {
    register(["repo-0"]);
    github.refuses = true;
    expect(await RepositoryInsightsService.getAllRepoSizes()).toEqual({
      sizes: {},
      measured: 0,
      total: 1,
      fetchedAt: null,
    });
  });

  it("drops a repository that is no longer public", async () => {
    register(publish(2));
    await RepositoryInsightsService.getAllRepoSizes();
    github.repositories.delete("repo-1");
    passTime(HOUR);
    const { sizes } = await RepositoryInsightsService.getAllRepoSizes();
    expect(Object.keys(sizes)).toEqual(["repo-0"]);
    expect([...documents.keys()]).toEqual(["owner/repo-0"]);
  });
});

describe("languages", () => {
  it("asks again only for a repository that was pushed to", async () => {
    register(publish(3));
    const first = await RepositoryInsightsService.getAllLanguages();
    expect(first).toMatchObject({ measured: 3, total: 3 });
    expect(first.languages["repo-0"].primary).toBe("TypeScript");
    expect(languageCalls()).toBe(3);

    passTime(2 * HOUR);
    await RepositoryInsightsService.getAllLanguages();
    await backgroundWork();
    expect(languageCalls()).toBe(3);

    github.repositories.get("repo-1")!.pushed_at = "2026-12-20T00:00:00Z";
    passTime(HOUR);
    await RepositoryInsightsService.getAllLanguages();
    await backgroundWork();
    expect(languageCalls()).toBe(4);
  });

  it("spends at most 30 calls an hour, a restart included, and gets to the rest after", async () => {
    register(publish(40));
    const first = await RepositoryInsightsService.getAllLanguages();
    expect(first).toMatchObject({ measured: 30, total: 40 });

    RepositoryInsightsService._resetForTests();
    await RepositoryInsightsService.getAllLanguages();
    await backgroundWork();
    expect(languageCalls()).toBe(30);

    passTime(HOUR + 1000);
    await RepositoryInsightsService.getAllLanguages();
    await backgroundWork();
    expect(languageCalls()).toBe(40);
    const { measured } = await RepositoryInsightsService.getAllLanguages();
    expect(measured).toBe(40);
  });

  it("keeps the last good answer when a newer one is refused", async () => {
    register(publish(1));
    const good = await RepositoryInsightsService.getAllLanguages();
    github.repositories.get("repo-0")!.pushed_at = "2026-12-20T00:00:00Z";
    passTime(HOUR);
    await RepositoryInsightsService.getAllRepoSizes();
    github.refuses = true;
    await RepositoryInsightsService.getAllLanguages();
    await backgroundWork();
    const after = await RepositoryInsightsService.getAllLanguages();
    expect(after.languages).toEqual(good.languages);
  });
});

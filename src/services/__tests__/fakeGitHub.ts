// ─── A GitHub of our own ────────────────────────────────────
// Counts its 60 calls an hour the way GitHub does, and a Mongo that only
// remembers. Import this before anything that imports the GitHub client:
// the client takes hold of `fetch` as it is loaded, and the real GitHub
// would get these calls.

import { vi } from "vitest";
import { initializeRegistry } from "../../config.ts";

export const HOUR = 3_600_000;
const HOURLY_CALLS = 60;
const PAGE_SIZE = 100;

interface FakeRepository {
  size: number;
  pushed_at: string | null;
  files: Record<string, string>;
}

/** Collection name → its documents by id. */
export const collections = new Map<string, Map<string, unknown>>();

function documentsOf(name: string): Map<string, unknown> {
  const documents = collections.get(name) ?? new Map<string, unknown>();
  collections.set(name, documents);
  return documents;
}

interface BulkOperation {
  replaceOne?: { replacement: { _id: string } };
  deleteMany?: { filter: { _id: { $in: string[] } } };
}

function fakeCollection(name: string) {
  const documents = documentsOf(name);
  return {
    find: () => ({
      toArray: async () => structuredClone([...documents.values()]),
    }),
    bulkWrite: async (operations: BulkOperation[]) => {
      for (const { replaceOne, deleteMany } of operations) {
        if (replaceOne)
          documents.set(
            replaceOne.replacement._id,
            structuredClone(replaceOne.replacement),
          );
        for (const id of deleteMany?.filter._id.$in ?? []) documents.delete(id);
      }
    },
  };
}

export const fakeMongoWrapper = {
  default: { getDb: () => ({ collection: fakeCollection }) },
};

export const github = {
  repositories: new Map<string, FakeRepository>(),
  /** Every call it answered or refused, by path. */
  calls: [] as string[],
  used: 0,
  hourEndsAtMs: 0,
  /** Paths that get no answer at all. */
  unreachable: (_path: string): boolean => false,
};

function described(name: string, { size, pushed_at }: FakeRepository) {
  return { full_name: `owner/${name}`, size, pushed_at };
}

function find(path: string): Response {
  const url = new URL(path, "https://api.github.com");
  if (url.pathname === "/users/owner/repos") {
    const page = Number(url.searchParams.get("page"));
    return Response.json(
      [...github.repositories]
        .slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE)
        .map(([name, repository]) => described(name, repository)),
    );
  }
  const [, , , name, kind, ...rest] = url.pathname.split("/");
  const repository = github.repositories.get(name);
  if (repository && !kind) return Response.json(described(name, repository));
  if (repository && kind === "languages")
    return Response.json({ TypeScript: 900, CSS: 100 });
  const text = repository?.files[rest.join("/")];
  if (text === undefined) return Response.json({}, { status: 404 });
  return Response.json({ content: Buffer.from(text).toString("base64") });
}

async function answer(input: unknown): Promise<Response> {
  const { pathname, search } = new URL(String(input));
  github.calls.push(pathname);
  if (Date.now() >= github.hourEndsAtMs) {
    github.used = 0;
    github.hourEndsAtMs = Math.ceil((Date.now() + HOUR) / 1000) * 1000;
  }
  if (github.unreachable(pathname)) {
    github.used++;
    throw new TypeError("fetch failed");
  }
  const isRefused = github.used >= HOURLY_CALLS;
  if (!isRefused) github.used++;
  const response = isRefused
    ? Response.json({}, { status: 403 })
    : find(pathname + search);
  response.headers.set(
    "x-ratelimit-remaining",
    String(HOURLY_CALLS - github.used),
  );
  response.headers.set("x-ratelimit-reset", String(github.hourEndsAtMs / 1000));
  return response;
}

vi.stubGlobal("fetch", answer);

export function resetGitHub(): void {
  collections.clear();
  github.repositories.clear();
  github.calls = [];
  github.used = 0;
  github.hourEndsAtMs = 0;
  github.unreachable = () => false;
}

/** Somebody else behind the same address spends what is left of the hour. */
export function spendTheHour(): void {
  github.used = HOURLY_CALLS;
  github.hourEndsAtMs = Math.ceil((Date.now() + HOUR) / 1000) * 1000;
}

export function publish(count: number, files = {}): string[] {
  const names = Array.from({ length: count }, (_, index) => `repo-${index}`);
  for (const name of names)
    github.repositories.set(name, {
      size: 10,
      pushed_at: "2026-12-01T00:00:00Z",
      files,
    });
  return names;
}

export function push(
  name: string,
  pushedAt: string | null = "2026-12-20T00:00:00Z",
): void {
  github.repositories.get(name)!.pushed_at = pushedAt;
}

/** Fill the owner's list to its last page, so that what comes later isn't in it. */
export function publishAThousand(): void {
  for (let index = 0; index < 1_000; index++)
    github.repositories.set(`other-${index}`, {
      size: 1,
      pushed_at: "2026-12-01T00:00:00Z",
      files: {},
    });
}

/** One project per repository; `sharing` has the projects that live in another one's. */
export function register(
  names: string[],
  sharing: Record<string, string> = {},
): void {
  const repositories = Object.entries(sharing).concat(
    names.map((name) => [name.toLowerCase(), name]),
  );
  initializeRegistry({
    projects: repositories.map(([id, name]) => ({
      id,
      label: id,
      repo: `https://github.com/owner/${name}`,
    })),
    infrastructure: [],
    devices: [],
  });
}

export function passTime(milliseconds: number): void {
  vi.useFakeTimers({ now: Date.now() + milliseconds, toFake: ["Date"] });
}

export function callsEndingIn(suffix: string): number {
  return github.calls.filter((path) => path.endsWith(suffix)).length;
}

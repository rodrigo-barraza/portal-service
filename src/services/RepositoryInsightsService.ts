// ─── Repository Insights ────────────────────────────────────
// Per-repository GitHub metadata (size, Linguist languages) for every
// registry project with a public repository, on a budget: there is no
// GitHub token, so the whole fleet has 60 calls an hour, shared with the
// topology's code analysis.
//
// One call per owner lists every public repository with its size and when
// it was last pushed to. Languages cost one call each, spent only where
// that push date moved. The last good answer of both is kept in Mongo and
// served until a newer one replaces it; a failure replaces nothing.

import {
  getErrorMessage,
  MILLISECONDS_PER_HOUR,
  MILLISECONDS_PER_MINUTE,
  parallelMap,
  withTimeoutFallback,
} from "@rodrigo-barraza/utilities-library";
import { MONGO_DB_NAME, PROJECTS } from "../config.ts";
import { COLLECTIONS } from "../constants.ts";
import logger from "../utils/logger.ts";
import {
  GitHubClient,
  type GitHubRepository,
} from "../wrappers/GitHubClient.ts";
import MongoWrapper from "../wrappers/MongoWrapper.ts";

const LISTING_TTL_MS = 10 * MILLISECONDS_PER_MINUTE;
// A list that failed is asked for again sooner, but not by every request.
const LISTING_RETRY_MS = 2 * MILLISECONDS_PER_MINUTE;
const LANGUAGE_CALLS_PER_HOUR = 30;
const LANGUAGE_CONCURRENCY = 4;
// A slow GitHub holds a request no longer than this: what is known serves.
const ANSWER_WITHIN_MS = 5_000;
const STORE_TIMEOUT_MS = 5_000;

export interface RepoSize {
  sizeKB: number;
  sizeBytes: number;
}

export interface LanguageBreakdown {
  primary: string | null;
  breakdown: Array<{ language: string; bytes: number; percent: number }>;
  totalBytes: number;
}

/** "https://github.com/owner/repo(.git)" → "owner/repo". */
export function extractRepoSlug(repoUrl: string): string | null {
  const matchedSlug = repoUrl.match(/github\.com\/(.+?)(?:\.git)?\/?$/);
  return matchedSlug ? matchedSlug[1] : null;
}

/** Linguist byte counts → sorted breakdown with one-decimal percentages. */
export function toLanguageBreakdown(
  languageBytes: Record<string, number>,
): LanguageBreakdown {
  const totalBytes = Object.values(languageBytes).reduce(
    (sum, bytes) => sum + bytes,
    0,
  );
  const sorted = Object.entries(languageBytes).sort(
    ([, firstBytes], [, secondBytes]) => secondBytes - firstBytes,
  );

  return {
    primary: sorted[0]?.[0] ?? null,
    breakdown: sorted.map(([language, bytes]) => ({
      language,
      bytes,
      percent:
        totalBytes > 0 ? Math.round((bytes / totalBytes) * 1000) / 10 : 0,
    })),
    totalBytes,
  };
}

/** What is known of one repository; `_id` is its lowercase "owner/repo". */
interface RepositoryRecord {
  _id: string;
  sizeKB: number;
  pushedAt: string | null;
  /** When GitHub last listed it. */
  listedAt: string;
  languages: LanguageBreakdown | null;
  /** The push the languages were counted at. */
  languagesPushedAt: string | null;
  languagesFetchedAt: string | null;
}

interface Measured {
  /** Projects with an answer. */
  measured: number;
  /** Projects with a GitHub repository, private ones included. */
  total: number;
  /** When GitHub last listed the repositories; null when it never has. */
  fetchedAt: string | null;
}

const records = new Map<string, RepositoryRecord>();
/** Owner → when its list is due again. */
const listingDueAtMs = new Map<string, number>();
/** When each language call of the last hour was made. */
let languageCallsAtMs: number[] = [];
/** Repository → the push whose languages were last asked for, and when. */
const languageAttempts = new Map<
  string,
  { pushedAt: string | null; atMs: number }
>();

let isStoreRead = false;
let listingInflight: Promise<void> | null = null;
let languagesInflight: Promise<void> | null = null;

/** [projectId, lowercase "owner/repo"] for every registry project with a GitHub repo. */
function projectRepositories(): Array<[string, string]> {
  const repositories: Array<[string, string]> = [];
  for (const [projectId, project] of Object.entries(PROJECTS)) {
    const slug = project.repo ? extractRepoSlug(project.repo) : null;
    if (slug) repositories.push([projectId, slug.toLowerCase()]);
  }
  return repositories;
}

function ownerOf(slug: string): string {
  return slug.split("/")[0];
}

function toRepoSize(sizeKB: number): RepoSize {
  return { sizeKB, sizeBytes: sizeKB * 1024 };
}

// ── Store ──────────────────────────────────────────────────

function getCollection() {
  return MongoWrapper.getDb(
    String(MONGO_DB_NAME),
  )?.collection<RepositoryRecord>(COLLECTIONS.REPOSITORY_INSIGHTS);
}

async function readStore(): Promise<void> {
  if (isStoreRead) return;
  try {
    const stored = await getCollection()
      ?.find({}, { timeoutMS: STORE_TIMEOUT_MS })
      .toArray();
    if (!stored) return;
    for (const record of stored) {
      if (!records.has(record._id)) records.set(record._id, record);
    }
    // The hour's budget outlives a restart
    languageCallsAtMs.push(
      ...stored.flatMap(({ languagesFetchedAt }) =>
        languagesFetchedAt ? [Date.parse(languagesFetchedAt)] : [],
      ),
    );
    isStoreRead = true;
  } catch (error: unknown) {
    logger.warn(
      `[RepositoryInsights] Stored answers not readable: ${getErrorMessage(error)}`,
    );
  }
}

async function writeStore(
  changed: RepositoryRecord[],
  removedSlugs: string[] = [],
): Promise<void> {
  if (changed.length === 0 && removedSlugs.length === 0) return;
  try {
    await getCollection()?.bulkWrite(
      [
        ...changed.map((record) => ({
          replaceOne: {
            filter: { _id: record._id },
            replacement: record,
            upsert: true,
          },
        })),
        { deleteMany: { filter: { _id: { $in: removedSlugs } } } },
      ],
      { ordered: false, timeoutMS: STORE_TIMEOUT_MS },
    );
  } catch (error: unknown) {
    logger.warn(
      `[RepositoryInsights] Answers not stored: ${getErrorMessage(error)}`,
    );
  }
}

// ── Listing ────────────────────────────────────────────────

/** Take a complete list over: sizes and push dates in, repositories no longer public out. */
async function applyListing(
  owner: string,
  registered: Set<string>,
  repositories: GitHubRepository[],
): Promise<void> {
  const listedAt = new Date().toISOString();
  const changed: RepositoryRecord[] = [];
  for (const repository of repositories) {
    const slug = repository.full_name.toLowerCase();
    if (!registered.has(slug)) continue;
    const known = records.get(slug);
    const record: RepositoryRecord = {
      _id: slug,
      languages: known?.languages ?? null,
      languagesPushedAt: known?.languagesPushedAt ?? null,
      languagesFetchedAt: known?.languagesFetchedAt ?? null,
      sizeKB: repository.size,
      pushedAt: repository.pushed_at,
      listedAt,
    };
    records.set(slug, record);
    changed.push(record);
  }

  const listed = new Set(changed.map((record) => record._id));
  const removed = [...records.keys()].filter(
    (slug) => ownerOf(slug) === owner && !listed.has(slug),
  );
  for (const slug of removed) records.delete(slug);
  await writeStore(changed, removed);
}

async function refreshListings(): Promise<void> {
  await readStore();
  const registered = new Set(projectRepositories().map(([, slug]) => slug));
  const owners = new Set([...registered].map(ownerOf));

  for (const owner of owners) {
    if (Date.now() < (listingDueAtMs.get(owner) ?? 0)) continue;
    const repositories = await GitHubClient.fetchOwnerRepositories(owner);
    listingDueAtMs.set(
      owner,
      Date.now() + (repositories ? LISTING_TTL_MS : LISTING_RETRY_MS),
    );
    if (repositories) await applyListing(owner, registered, repositories);
  }
}

/** The owners' lists, shared by concurrent callers and waited for only so long. */
async function ensureListings(): Promise<void> {
  listingInflight ??= refreshListings().finally(() => {
    listingInflight = null;
  });
  await withTimeoutFallback(listingInflight, ANSWER_WITHIN_MS);
}

// ── Languages ──────────────────────────────────────────────

/** Repositories pushed to since their languages were counted, the never counted first, as many as the hour still allows. */
function dueForLanguages(nowMs: number): RepositoryRecord[] {
  languageCallsAtMs = languageCallsAtMs.filter(
    (atMs) => nowMs - atMs < MILLISECONDS_PER_HOUR,
  );
  const registered = new Set(projectRepositories().map(([, slug]) => slug));
  return [...records.values()]
    .filter((record) => {
      if (!registered.has(record._id)) return false;
      if (record.languages && record.languagesPushedAt === record.pushedAt)
        return false;
      // One that keeps failing must not eat the budget of the others
      const attempt = languageAttempts.get(record._id);
      return (
        attempt?.pushedAt !== record.pushedAt ||
        nowMs - attempt.atMs >= MILLISECONDS_PER_HOUR
      );
    })
    .sort(
      (first, second) =>
        Number(first.languages !== null) - Number(second.languages !== null),
    )
    .slice(0, Math.max(0, LANGUAGE_CALLS_PER_HOUR - languageCallsAtMs.length));
}

async function fetchLanguages(slug: string, pushedAt: string | null) {
  if (GitHubClient.isRateLimited()) return;
  const atMs = Date.now();
  languageCallsAtMs.push(atMs);
  const languageBytes = await GitHubClient.fetchRepoLanguages(slug);
  // Refused for the quota, not for this repository: it stays due
  if (!languageBytes && GitHubClient.isRateLimited()) return;
  languageAttempts.set(slug, { pushedAt, atMs });
  const record = records.get(slug);
  if (!languageBytes || !record) return;

  record.languages = toLanguageBreakdown(languageBytes);
  record.languagesPushedAt = pushedAt;
  record.languagesFetchedAt = new Date(atMs).toISOString();
  await writeStore([record]);
}

function refreshLanguages(): Promise<void> {
  languagesInflight ??= parallelMap(
    dueForLanguages(Date.now()),
    (record) => fetchLanguages(record._id, record.pushedAt),
    { concurrency: LANGUAGE_CONCURRENCY },
  )
    .then(() => {})
    .catch((error: unknown) => {
      logger.warn(
        `[RepositoryInsights] Languages not refreshed: ${getErrorMessage(error)}`,
      );
    })
    .finally(() => {
      languagesInflight = null;
    });
  return languagesInflight;
}

// ── Answers ────────────────────────────────────────────────

/** The known answers by project, with how much of the fleet they cover. */
function collectByProject<T>(
  read: (record: RepositoryRecord) => T | null,
): { byProject: Record<string, T> } & Measured {
  const repositories = projectRepositories();
  const byProject: Record<string, T> = {};
  let fetchedAt: string | null = null;
  for (const [projectId, slug] of repositories) {
    const record = records.get(slug);
    if (!record) continue;
    if (!fetchedAt || record.listedAt > fetchedAt) fetchedAt = record.listedAt;
    const value = read(record);
    if (value !== null) byProject[projectId] = value;
  }
  return {
    byProject,
    measured: Object.keys(byProject).length,
    total: repositories.length,
    fetchedAt,
  };
}

export default class RepositoryInsightsService {
  public static async getRepoSize(slug: string): Promise<RepoSize | null> {
    await ensureListings();
    const record = records.get(slug.toLowerCase());
    return record ? toRepoSize(record.sizeKB) : null;
  }

  public static async getAllRepoSizes(): Promise<
    { sizes: Record<string, RepoSize> } & Measured
  > {
    await ensureListings();
    const { byProject, ...measured } = collectByProject((record) =>
      toRepoSize(record.sizeKB),
    );
    return { sizes: byProject, ...measured };
  }

  public static async getAllLanguages(): Promise<
    { languages: Record<string, LanguageBreakdown> } & Measured
  > {
    await ensureListings();
    const refresh = refreshLanguages();
    // Only an empty page waits for the counts; any other shows the last
    // good ones and has the new ones on its next visit.
    const hasLanguages = [...records.values()].some(
      (record) => record.languages !== null,
    );
    if (!hasLanguages) await withTimeoutFallback(refresh, ANSWER_WITHIN_MS);

    const { byProject, ...measured } = collectByProject(
      (record) => record.languages,
    );
    return { languages: byProject, ...measured };
  }

  /** Test hook — forgets everything, as a restart does. */
  public static _resetForTests(): void {
    records.clear();
    listingDueAtMs.clear();
    languageCallsAtMs = [];
    languageAttempts.clear();
    isStoreRead = false;
    listingInflight = null;
    languagesInflight = null;
  }
}

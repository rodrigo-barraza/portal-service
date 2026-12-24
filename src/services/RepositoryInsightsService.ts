// ─── Repository Insights ────────────────────────────────────
// Per-repository GitHub metadata (size, Linguist languages) for every
// registry project with a public repository, within the calls an hour that
// GitHubBudget leaves them.
//
// One call per owner lists every public repository with its size and when
// it was last pushed to. Languages cost one call each, spent only where
// that push date moved. An owner may have more repositories than the list
// goes; the registered ones it leaves out are asked for by name, a few at a
// time. The last good answer of all is kept in Mongo and served until a
// newer one replaces it; a failure replaces nothing.

import {
  getErrorMessage,
  MILLISECONDS_PER_MINUTE,
  parallelMap,
  withTimeoutFallback,
} from "@rodrigo-barraza/utilities-library";
import { PROJECTS } from "../config.ts";
import { COLLECTIONS } from "../constants.ts";
import logger from "../utils/logger.ts";
import { PushAttempts } from "../utils/PushAttempts.ts";
import {
  GitHubClient,
  type GitHubRepository,
  type OwnerRepositories,
} from "../wrappers/GitHubClient.ts";
import { RecordStore } from "../wrappers/RecordStore.ts";
import { EcosystemResolver } from "./code-analysis/EcosystemResolver.ts";

// Per call that the list took, so a long one costs no more calls an hour
// than a short one.
const LISTING_TTL_MS = 10 * MILLISECONDS_PER_MINUTE;
// A list that failed is asked for again sooner, but not by every request.
const LISTING_RETRY_MS = 2 * MILLISECONDS_PER_MINUTE;
/** Repositories asked for by name after a list that was cut off. */
const LOOKUPS_PER_LISTING = 5;
const LANGUAGE_CONCURRENCY = 4;
// A slow GitHub holds a request no longer than this: what is known serves.
const ANSWER_WITHIN_MS = 5_000;

export interface RepoSize {
  sizeKB: number;
  sizeBytes: number;
}

export interface DatedRepoSize extends RepoSize {
  /** When code was last pushed; null for an empty repository. */
  pushedAt: string | null;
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
export interface RepositoryRecord {
  _id: string;
  sizeKB: number;
  pushedAt: string | null;
  /** When GitHub last listed it, or answered for it by name. */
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

const store = new RecordStore<RepositoryRecord>(
  COLLECTIONS.REPOSITORY_INSIGHTS,
);
const { records } = store;
/** Owner → when its list is due again. */
const listingDueAtMs = new Map<string, number>();
/** "owner/repo" → when it was last asked for by name, public or not. */
const lookedUpAtMs = new Map<string, number>();
const languageAttempts = new PushAttempts();

let listingInflight: Promise<void> | null = null;
let languagesInflight: Promise<void> | null = null;

/** [projectId, lowercase "owner/repo"] for every registry project with a GitHub repo. */
export function projectRepositories(): Array<[string, string]> {
  const repositories: Array<[string, string]> = [];
  for (const [projectId, project] of Object.entries(PROJECTS)) {
    const slug = project.repo ? extractRepoSlug(project.repo) : null;
    if (slug) repositories.push([projectId, slug.toLowerCase()]);
  }
  return repositories;
}

function registeredSlugs(): Set<string> {
  return new Set(projectRepositories().map(([, slug]) => slug));
}

export function toRepoSize(sizeKB: number): RepoSize {
  return { sizeKB, sizeBytes: sizeKB * 1024 };
}

// ── Listing ────────────────────────────────────────────────

/** What is known of a repository, with what GitHub said of it just now. */
async function keepRepositories(
  repositories: Array<[string, GitHubRepository]>,
  removed: string[],
): Promise<void> {
  const listedAt = new Date().toISOString();
  const changed = repositories.map(([slug, repository]): RepositoryRecord => {
    const known = records.get(slug);
    return {
      _id: slug,
      languages: known?.languages ?? null,
      languagesPushedAt: known?.languagesPushedAt ?? null,
      languagesFetchedAt: known?.languagesFetchedAt ?? null,
      sizeKB: repository.size,
      pushedAt: repository.pushed_at,
      listedAt,
    };
  });
  await store.save(changed, removed);
}

/**
 * Ask by name for registered repositories that a cut-off list left out,
 * those that waited longest first. Returns how many calls it took.
 */
async function lookUp(leftOut: string[]): Promise<number> {
  const askedAtMs = (slug: string) =>
    Math.max(
      lookedUpAtMs.get(slug) ?? 0,
      Date.parse(records.get(slug)?.listedAt ?? "") || 0,
    );
  const next = leftOut
    .toSorted((first, second) => askedAtMs(first) - askedAtMs(second))
    .slice(0, LOOKUPS_PER_LISTING);

  let calls = 0;
  for (const slug of next) {
    if (GitHubClient.allowance("listing") === 0) break;
    const answer = await GitHubClient.fetchRepository(slug);
    calls++;
    // Refused for how much was asked, not for this repository: it goes first again
    if (!answer && GitHubClient.allowance("listing") === 0) break;
    lookedUpAtMs.set(slug, Date.now());
    if (answer?.repository)
      await keepRepositories([[slug, answer.repository]], []);
    else if (answer) await keepRepositories([], [slug]);
  }
  return calls;
}

/**
 * Take a list over: sizes and push dates in, and repositories no longer
 * public out. Returns how many calls went to what it left out.
 */
async function applyListing(
  owner: string,
  { repositories, isComplete }: OwnerRepositories,
): Promise<number> {
  const listed = new Map(
    repositories.map((repository) => [
      repository.full_name.toLowerCase(),
      repository,
    ]),
  );
  const registered = registeredSlugs();
  const isOwners = (slug: string) => slug.startsWith(`${owner}/`);
  await keepRepositories(
    [...listed].filter(([slug]) => registered.has(slug)),
    // What a list that was cut off leaves out may well be there still
    [...records.keys()].filter(
      (slug) =>
        isOwners(slug) &&
        (!registered.has(slug) || (isComplete && !listed.has(slug))),
    ),
  );
  if (isComplete) return 0;
  return lookUp(
    [...registered].filter((slug) => isOwners(slug) && !listed.has(slug)),
  );
}

async function refreshListings(): Promise<void> {
  await store.load();
  const owners = new Set(
    [...EcosystemResolver.deriveEcosystemOwners().owners].map((owner) =>
      owner.toLowerCase(),
    ),
  );

  for (const owner of owners) {
    if (Date.now() < (listingDueAtMs.get(owner) ?? 0)) continue;
    const listing = await GitHubClient.fetchOwnerRepositories(owner);
    const lookups = listing ? await applyListing(owner, listing) : 0;
    listingDueAtMs.set(
      owner,
      Date.now() +
        (listing
          ? LISTING_TTL_MS * (listing.pages + lookups)
          : LISTING_RETRY_MS),
    );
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
function dueForLanguages(): RepositoryRecord[] {
  const registered = registeredSlugs();
  return [...records.values()]
    .filter(
      ({ _id: slug, languages, languagesPushedAt, pushedAt }) =>
        registered.has(slug) &&
        (!languages || languagesPushedAt !== pushedAt) &&
        !languageAttempts.isTooSoon(slug, pushedAt),
    )
    .sort(
      (first, second) =>
        Number(first.languages !== null) - Number(second.languages !== null),
    )
    .slice(0, GitHubClient.allowance("languages"));
}

async function fetchLanguages(slug: string, pushedAt: string | null) {
  if (GitHubClient.allowance("languages") === 0) return;
  const languageBytes = await GitHubClient.fetchRepoLanguages(slug);
  // Refused for how much was asked, not for this repository: it stays due
  if (!languageBytes && GitHubClient.allowance("languages") === 0) return;
  languageAttempts.note(slug, pushedAt);
  const record = records.get(slug);
  if (!languageBytes || !record) return;

  await store.save([
    {
      ...record,
      languages: toLanguageBreakdown(languageBytes),
      languagesPushedAt: pushedAt,
      languagesFetchedAt: new Date().toISOString(),
    },
  ]);
}

function refreshLanguages(): Promise<void> {
  languagesInflight ??= parallelMap(
    dueForLanguages(),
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
  /** What GitHub lists of the registry's repositories, by lowercase "owner/repo". */
  public static async getListed(): Promise<
    ReadonlyMap<string, RepositoryRecord>
  > {
    await ensureListings();
    return records;
  }

  public static async getAllRepoSizes(): Promise<
    { sizes: Record<string, DatedRepoSize> } & Measured
  > {
    await ensureListings();
    const { byProject, ...measured } = collectByProject(
      ({ sizeKB, pushedAt }) => ({ ...toRepoSize(sizeKB), pushedAt }),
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
    store._resetForTests();
    listingDueAtMs.clear();
    lookedUpAtMs.clear();
    languageAttempts.clear();
    listingInflight = null;
    languagesInflight = null;
  }
}

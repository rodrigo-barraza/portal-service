// ─── Repository Files ───────────────────────────────────────
// What the topology reads out of each repository: the packages it depends
// on and the services its settings name. Up to five calls a repository,
// so it is read again only after a push, with what the hour has left once
// sizes and languages had theirs. What was read last stands until then.

import { MILLISECONDS_PER_HOUR } from "@rodrigo-barraza/utilities-library";
import { GITHUB_PAT } from "../../config.ts";
import { COLLECTIONS } from "../../constants.ts";
import { PushAttempts } from "../../utils/PushAttempts.ts";
import { GitHubClient } from "../../wrappers/GitHubClient.ts";
import { RecordStore } from "../../wrappers/RecordStore.ts";
import type { RepositoryRecord } from "../RepositoryInsightsService.ts";

const CONFIG_PATHS = [
  "config.ts",
  "src/config.ts",
  "config.js",
  "src/config.js",
];
const CALLS_PER_REPOSITORY = 1 + CONFIG_PATHS.length;

export interface RepositoryFiles {
  /** Lowercase "owner/repo". */
  _id: string;
  /** The push they were read at; null for a repository GitHub doesn't list. */
  pushedAt: string | null;
  readAt: string;
  /** [name, version] of every package it depends on. */
  packages: Array<[string, string]>;
  /** Settings that name a service, like "NOTES_SERVICE_URL". */
  serviceVariables: string[];
}

const store = new RecordStore<RepositoryFiles>(COLLECTIONS.REPOSITORY_FILES);
const attempts = new PushAttempts();

function packagesIn(packageJson: string | null): Array<[string, string]> {
  if (!packageJson) return [];
  try {
    const { dependencies, devDependencies } = JSON.parse(packageJson);
    return Object.entries({ ...dependencies, ...devDependencies });
  } catch {
    return [];
  }
}

function serviceVariablesIn(config: string | null): string[] {
  const names =
    config?.match(
      /(?:NEXT_PUBLIC_)?[A-Z][A-Z0-9_]*?_SERVICE_(?:URL|PUBLIC_URL)\b/g,
    ) ?? [];
  return [...new Set(names.map((name) => name.replace(/^NEXT_PUBLIC_/, "")))];
}

/** Null when GitHub didn't answer for one of the files. */
async function readRepository(
  slug: string,
  pushedAt: string | null,
): Promise<RepositoryFiles | null> {
  const packageJson = await GitHubClient.fetchFile(slug, "package.json");
  if (!packageJson) return null;

  let config: string | null = null;
  for (const path of CONFIG_PATHS) {
    const file = await GitHubClient.fetchFile(slug, path);
    if (!file) return null;
    config = file.text;
    if (config) break;
  }
  return {
    _id: slug,
    pushedAt,
    readAt: new Date().toISOString(),
    packages: packagesIn(packageJson.text),
    serviceVariables: serviceVariablesIn(config),
  };
}

function isDue(slug: string, listed: RepositoryRecord | undefined): boolean {
  const known = store.records.get(slug);
  if (attempts.isTooSoon(slug, listed?.pushedAt ?? null)) return false;
  if (listed) return known?.pushedAt !== listed.pushedAt;
  // Not listed is private or gone. Only a token can read it, and nothing
  // says when it was pushed to.
  return (
    Boolean(GITHUB_PAT) &&
    (!known || Date.now() - Date.parse(known.readAt) >= MILLISECONDS_PER_HOUR)
  );
}

async function refreshRepository(
  slug: string,
  pushedAt: string | null,
): Promise<void> {
  const files = await readRepository(slug, pushedAt);
  // Refused for how much was asked, not for this repository: it stays due
  if (!files && GitHubClient.allowance("analysis") === 0) return;
  attempts.note(slug, pushedAt);
  if (files) await store.save([files]);
}

/**
 * The files of these repositories, by slug, after reading as many of those
 * that are due as the hour allows. One that was never read is absent.
 */
export async function readRepositories(
  slugs: string[],
  listed: ReadonlyMap<string, RepositoryRecord>,
): Promise<ReadonlyMap<string, RepositoryFiles>> {
  await store.load();
  // Without a token, one that is no longer listed is no longer public
  if (!GITHUB_PAT && listed.size > 0) {
    const gone = [...store.records.keys()].filter((slug) => !listed.has(slug));
    await store.save([], gone);
  }

  // Projects may share a repository; one reading serves them all
  const due = [...new Set(slugs)]
    .filter((slug) => isDue(slug, listed.get(slug)))
    .sort(
      (first, second) =>
        Number(store.records.has(first)) - Number(store.records.has(second)),
    );
  while (due.length > 0) {
    // Begun only where the calls to finish it are there
    const affordable = Math.floor(
      GitHubClient.allowance("analysis") / CALLS_PER_REPOSITORY,
    );
    if (affordable === 0) break;
    await Promise.all(
      due
        .splice(0, affordable)
        .map((slug) =>
          refreshRepository(slug, listed.get(slug)?.pushedAt ?? null),
        ),
    );
  }
  return store.records;
}

/** Test hook — forgets everything, as a restart does. */
export function _resetRepositoryFilesForTests(): void {
  store._resetForTests();
  attempts.clear();
}

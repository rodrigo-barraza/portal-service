import { getErrorMessage } from "@rodrigo-barraza/utilities-library";
import { createGitHubClient } from "@rodrigo-barraza/utilities-library/github";
import { GITHUB_PAT } from "../config.ts";
import logger from "../utils/logger.ts";

// Shared transport: base URL, v3 Accept header, User-Agent, optional Bearer
// auth. requestRaw() never throws on non-2xx, so the status/rate-limit
// branching below sees the raw Response exactly as before.
const gitHubApiClient = createGitHubClient({
  token: GITHUB_PAT || undefined,
  userAgent: "portal-service",
});

/** One entry of an owner's repository list. */
export interface GitHubRepository {
  full_name: string;
  /** Kilobytes. */
  size: number;
  /** When code was last pushed; null for an empty repository. */
  pushed_at: string | null;
}

export interface GitHubContentDetails {
  content?: string;
  size?: number;
  [key: string]: unknown;
}

export interface GitHubFetchStats {
  requests: number;
  failures: number;
  unauthorized: number;
  rateLimited: number;
  notFound: number;
}

export class GitHubClient {
  private static readonly DEFAULT_TIMEOUT_MILLISECONDS = 8000;
  private static readonly PAGE_SIZE = 100;
  private static readonly MAXIMUM_PAGES = 10;
  /** Used where GitHub says it limits us but not until when. */
  private static readonly RATE_LIMIT_FALLBACK_MILLISECONDS = 15 * 60_000;

  // Without a token GitHub answers 60 calls an hour, shared by everything
  // behind the same address. Once it refuses, asking again only prolongs it.
  private static rateLimitedUntilMs = 0;

  // Rolling counters since the last resetStats() — lets callers (e.g. the
  // code-analysis pipeline) distinguish "no edges found" from "GitHub was
  // unreachable / unauthorized" and surface that to the UI.
  private static stats: GitHubFetchStats = GitHubClient.emptyStats();

  private static emptyStats(): GitHubFetchStats {
    return {
      requests: 0,
      failures: 0,
      unauthorized: 0,
      rateLimited: 0,
      notFound: 0,
    };
  }

  public static resetStats(): void {
    this.stats = this.emptyStats();
  }

  public static getStats(): GitHubFetchStats {
    return { ...this.stats };
  }

  /** Whether GitHub refused for the hour's quota and it isn't over yet. */
  public static isRateLimited(): boolean {
    return Date.now() < this.rateLimitedUntilMs;
  }

  /** Test hook — forgets a rate limit. */
  public static _resetRateLimitForTests(): void {
    this.rateLimitedUntilMs = 0;
  }

  private static noteRateLimit(response: Response): void {
    const resetsAtMs =
      Number(response.headers.get("x-ratelimit-reset")) * 1000 || 0;
    this.rateLimitedUntilMs =
      resetsAtMs > Date.now()
        ? resetsAtMs
        : Date.now() + this.RATE_LIMIT_FALLBACK_MILLISECONDS;
    logger.warn(
      `[GitHubClient] Hourly quota used up, no calls until ${new Date(this.rateLimitedUntilMs).toISOString()}`,
    );
  }

  public static async fetchJson<T>(
    requestPath: string,
    timeoutMilliseconds: number = this.DEFAULT_TIMEOUT_MILLISECONDS,
  ): Promise<T | null> {
    this.stats.requests++;
    if (this.isRateLimited()) {
      this.stats.failures++;
      this.stats.rateLimited++;
      return null;
    }

    try {
      const response = await gitHubApiClient.requestRaw(requestPath, {
        timeoutMilliseconds,
      });

      if (!response.ok) {
        this.stats.failures++;
        if (response.status === 401) this.stats.unauthorized++;
        if (response.status === 404) this.stats.notFound++;
        const isRateLimit =
          response.status === 429 ||
          (response.status === 403 &&
            response.headers.get("x-ratelimit-remaining") === "0");
        if (isRateLimit) {
          this.stats.rateLimited++;
          this.noteRateLimit(response);
        } else if (response.status === 403) {
          this.stats.unauthorized++;
          logger.warn(`[GitHubClient] Forbidden: ${requestPath}`);
        }
        return null;
      }

      return (await response.json()) as T;
    } catch (error: unknown) {
      this.stats.failures++;
      const errorMessage = getErrorMessage(error);
      logger.warn(
        `[GitHubClient] Request to ${requestPath} failed: ${errorMessage}`,
      );
      return null;
    }
  }

  public static async fetchFile(
    repoSlug: string,
    filePath: string,
  ): Promise<string | null> {
    const fileDetails = await this.fetchJson<GitHubContentDetails>(
      `/repos/${repoSlug}/contents/${filePath}`,
    );

    if (!fileDetails || !fileDetails.content) {
      return null;
    }

    return Buffer.from(fileDetails.content, "base64").toString("utf-8");
  }

  /**
   * Every public repository of an owner, in one call per hundred. Null when
   * any page failed: a part of the list would read as repositories gone.
   */
  public static async fetchOwnerRepositories(
    owner: string,
  ): Promise<GitHubRepository[] | null> {
    const repositories: GitHubRepository[] = [];
    for (let page = 1; page <= this.MAXIMUM_PAGES; page++) {
      const entries = await this.fetchJson<GitHubRepository[]>(
        `/users/${owner}/repos?per_page=${this.PAGE_SIZE}&type=owner&page=${page}`,
      );
      if (!Array.isArray(entries)) return null;
      repositories.push(...entries);
      if (entries.length < this.PAGE_SIZE) break;
    }
    return repositories;
  }

  public static async fetchRepoLanguages(
    repoSlug: string,
  ): Promise<Record<string, number> | null> {
    return this.fetchJson<Record<string, number>>(
      `/repos/${repoSlug}/languages`,
    );
  }
}

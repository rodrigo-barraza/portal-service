import {
  getErrorMessage,
  MILLISECONDS_PER_MINUTE,
  MILLISECONDS_PER_SECOND,
} from "@rodrigo-barraza/utilities-library";
import { createGitHubClient } from "@rodrigo-barraza/utilities-library/github";
import { GITHUB_PAT } from "../config.ts";
import logger from "../utils/logger.ts";
import { GitHubBudget, type GitHubPurpose } from "./GitHubBudget.ts";

// Shared transport: base URL, v3 Accept header, User-Agent, optional Bearer
// auth. requestRaw() never throws on non-2xx, so the status/rate-limit
// branching below sees the raw Response exactly as before.
const gitHubApiClient = createGitHubClient({
  token: GITHUB_PAT || undefined,
  userAgent: "portal-service",
});

// Until GitHub's first answer says what is really left
const HOURLY_CALLS = GITHUB_PAT ? 5_000 : 60;

/** A repository, as an owner's list has it and as it is answered by itself. */
export interface GitHubRepository {
  full_name: string;
  private?: boolean;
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

export interface OwnerRepositories {
  repositories: GitHubRepository[];
  /** How many calls the list took. */
  pages: number;
  /** False when the owner has more than were asked for. */
  isComplete: boolean;
}

export interface GitHubFetchStats {
  requests: number;
  failures: number;
  unauthorized: number;
  /** Refused by GitHub, or not sent because the hour's calls are spent. */
  rateLimited: number;
  notFound: number;
}

export class GitHubClient {
  private static readonly DEFAULT_TIMEOUT_MILLISECONDS = 8000;
  private static readonly PAGE_SIZE = 100;
  private static readonly MAXIMUM_PAGES = 10;
  /** Used where GitHub says it limits us but not until when. */
  private static readonly REFUSED_PAUSE_MILLISECONDS =
    15 * MILLISECONDS_PER_MINUTE;

  private static budget = new GitHubBudget(HOURLY_CALLS);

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

  /** How many calls may be made now for a purpose. */
  public static allowance(purpose: GitHubPurpose): number {
    return this.budget.allowance(purpose);
  }

  /** Test hook — forgets what was spent, as a restart does. */
  public static _resetBudgetForTests(): void {
    this.budget = new GitHubBudget(HOURLY_CALLS);
  }

  /** Whether GitHub refused for how much we ask, and not for what. */
  private static isRateLimit({ status, headers }: Response): boolean {
    return (
      status === 429 ||
      (status === 403 &&
        (headers.get("x-ratelimit-remaining") === "0" ||
          headers.has("retry-after")))
    );
  }

  private static noteRateLimit({ headers }: Response): void {
    this.stats.rateLimited++;
    // The hour's count at zero says by itself until when; asking again
    // after any other refusal only prolongs it.
    if (
      headers.get("x-ratelimit-remaining") !== "0" ||
      !headers.get("x-ratelimit-reset")
    ) {
      const retryAfterMs =
        Number(headers.get("retry-after")) * MILLISECONDS_PER_SECOND;
      this.budget.pauseUntil(
        Date.now() + (retryAfterMs || this.REFUSED_PAUSE_MILLISECONDS),
      );
    }
    logger.warn("[GitHubClient] GitHub refuses more calls for now");
  }

  /** The answer to one call, or null when there was none or no call left for it. */
  private static async request(
    requestPath: string,
    purpose: GitHubPurpose,
  ): Promise<Response | null> {
    this.stats.requests++;
    if (!this.budget.take(purpose)) {
      this.stats.failures++;
      this.stats.rateLimited++;
      return null;
    }

    let headers: Headers | null = null;
    try {
      const response = await gitHubApiClient.requestRaw(requestPath, {
        timeoutMilliseconds: this.DEFAULT_TIMEOUT_MILLISECONDS,
      });
      ({ headers } = response);
      if (response.ok) return response;

      this.stats.failures++;
      if (response.status === 401) this.stats.unauthorized++;
      if (response.status === 404) this.stats.notFound++;
      if (this.isRateLimit(response)) {
        this.noteRateLimit(response);
      } else if (response.status === 403) {
        this.stats.unauthorized++;
        logger.warn(`[GitHubClient] Forbidden: ${requestPath}`);
      }
      return response;
    } catch (error: unknown) {
      this.noteFailure(requestPath, error);
      return null;
    } finally {
      this.budget.settle(headers);
    }
  }

  private static noteFailure(requestPath: string, error: unknown): void {
    this.stats.failures++;
    logger.warn(
      `[GitHubClient] Request to ${requestPath} failed: ${getErrorMessage(error)}`,
    );
  }

  private static async fetchJson<T>(
    requestPath: string,
    purpose: GitHubPurpose,
  ): Promise<T | null> {
    const response = await this.request(requestPath, purpose);
    if (!response?.ok) return null;
    try {
      return (await response.json()) as T;
    } catch (error: unknown) {
      this.noteFailure(requestPath, error);
      return null;
    }
  }

  /**
   * A file's text, null inside when the repository has no such file. Null
   * itself when GitHub didn't say, which must not read as "no such file".
   */
  public static async fetchFile(
    repoSlug: string,
    filePath: string,
  ): Promise<{ text: string | null } | null> {
    const response = await this.request(
      `/repos/${repoSlug}/contents/${filePath}`,
      "analysis",
    );
    if (response?.status === 404) return { text: null };
    if (!response?.ok) return null;
    try {
      const { content } = (await response.json()) as GitHubContentDetails;
      return {
        text: content ? Buffer.from(content, "base64").toString("utf-8") : null,
      };
    } catch (error: unknown) {
      this.noteFailure(filePath, error);
      return null;
    }
  }

  /**
   * The public repositories of an owner, in one call per hundred. Null when
   * any page failed: a part of the list would read as repositories gone.
   */
  public static async fetchOwnerRepositories(
    owner: string,
  ): Promise<OwnerRepositories | null> {
    const repositories: GitHubRepository[] = [];
    for (let page = 1; page <= this.MAXIMUM_PAGES; page++) {
      const entries = await this.fetchJson<GitHubRepository[]>(
        `/users/${owner}/repos?per_page=${this.PAGE_SIZE}&type=owner&page=${page}`,
        "listing",
      );
      if (!Array.isArray(entries)) return null;
      repositories.push(...entries);
      if (entries.length < this.PAGE_SIZE)
        return { repositories, pages: page, isComplete: true };
    }
    logger.warn(
      `[GitHubClient] ${owner} has more repositories than the ${repositories.length} listed`,
    );
    return { repositories, pages: this.MAXIMUM_PAGES, isComplete: false };
  }

  /**
   * One repository by its name, null inside when it isn't public. Null itself
   * when GitHub didn't say. A token would be shown private ones as well,
   * which an owner's list leaves out.
   */
  public static async fetchRepository(
    repoSlug: string,
  ): Promise<{ repository: GitHubRepository | null } | null> {
    const response = await this.request(`/repos/${repoSlug}`, "listing");
    if (response?.status === 404) return { repository: null };
    if (!response?.ok) return null;
    try {
      const repository = (await response.json()) as GitHubRepository;
      return { repository: repository.private ? null : repository };
    } catch (error: unknown) {
      this.noteFailure(repoSlug, error);
      return null;
    }
  }

  public static async fetchRepoLanguages(
    repoSlug: string,
  ): Promise<Record<string, number> | null> {
    return this.fetchJson<Record<string, number>>(
      `/repos/${repoSlug}/languages`,
      "languages",
    );
  }
}

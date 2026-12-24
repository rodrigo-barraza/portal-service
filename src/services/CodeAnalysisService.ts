import { GITHUB_PAT, PROJECTS } from "../config.ts";
import logger from "../utils/logger.ts";
import { createDedupedTtlCache } from "../utils/cache.ts";
import {
  GitHubClient,
  type GitHubFetchStats,
} from "../wrappers/GitHubClient.ts";
import {
  EcosystemResolver,
  type EcosystemOwners,
} from "./code-analysis/EcosystemResolver.ts";
import {
  readRepositories,
  type RepositoryFiles,
} from "./code-analysis/RepositoryFiles.ts";
import RepositoryInsightsService, {
  projectRepositories,
  toRepoSize,
  type RepoSize,
} from "./RepositoryInsightsService.ts";

const CACHE_TTL_MILLISECONDS = 15 * 60 * 1000;

interface ImportEdge {
  target: string;
  package: string;
}

interface ApiCallEdge {
  target: string;
  envVar: string;
}

interface ProjectAnalysis {
  imports: ImportEdge[];
  apiCalls: ApiCallEdge[];
}

interface GitHubHealth {
  tokenConfigured: boolean;
  status: "ok" | "degraded" | "unavailable";
  stats: GitHubFetchStats;
}

interface AnalysisResult {
  dependencies: Record<string, ProjectAnalysis>;
  repoSizes: Record<string, RepoSize>;
  owners: Record<string, string>;
  analyzedAt: string;
  github: GitHubHealth;
  /** Projects whose repository was read, now or earlier. */
  measured: number;
  /** Projects with a GitHub repository, private ones included. */
  total: number;
}

const ANALYSIS_CACHE_KEY = "analysis";

// Deduped: concurrent callers share one run. Two overlapping runs would
// also reset each other's GitHub request stats mid-flight.
const analysisCache = createDedupedTtlCache();

/** Whether the connections shown are all there are to detect. */
function githubStatus(measured: number, total: number): GitHubHealth["status"] {
  if (measured === total) return "ok";
  return measured === 0 ? "unavailable" : "degraded";
}

function importsOf(
  projectId: string,
  { packages }: RepositoryFiles,
  ecosystemOwners: EcosystemOwners,
): ImportEdge[] {
  return packages.flatMap(([name, version]) => {
    const target = EcosystemResolver.resolveEcosystemId(
      name,
      version,
      ecosystemOwners,
    );
    return target && target !== projectId && Object.hasOwn(PROJECTS, target)
      ? [{ target, package: name }]
      : [];
  });
}

/** "PAPER_TILES_SERVICE_URL" → the project "paper-tiles-service". */
function apiCallsOf(
  projectId: string,
  { serviceVariables }: RepositoryFiles,
): ApiCallEdge[] {
  return serviceVariables.flatMap((envVar) => {
    const target = envVar
      .replace(/_(?:PUBLIC_)?URL$/, "")
      .toLowerCase()
      .replaceAll("_", "-");
    return target !== projectId && Object.hasOwn(PROJECTS, target)
      ? [{ target, envVar }]
      : [];
  });
}

export default class CodeAnalysisService {
  public static analyze(forceRefresh = false): Promise<AnalysisResult> {
    if (forceRefresh) analysisCache.delete(ANALYSIS_CACHE_KEY);
    return analysisCache.get(ANALYSIS_CACHE_KEY, CACHE_TTL_MILLISECONDS, () =>
      CodeAnalysisService._runAnalysis(),
    );
  }

  private static async _runAnalysis(): Promise<AnalysisResult> {
    const startTimestamp = Date.now();
    GitHubClient.resetStats();

    const ecosystemOwners = EcosystemResolver.deriveEcosystemOwners();
    const repositories = projectRepositories();
    const listed = await RepositoryInsightsService.getListed();
    const files = await readRepositories(
      repositories.map(([, slug]) => slug),
      listed,
    );

    const dependencies: Record<string, ProjectAnalysis> = {};
    const repoSizes: Record<string, RepoSize> = {};
    let measured = 0;
    for (const [projectId, slug] of repositories) {
      const read = files.get(slug);
      if (read) measured++;
      dependencies[projectId] = {
        imports: read ? importsOf(projectId, read, ecosystemOwners) : [],
        apiCalls: read ? apiCallsOf(projectId, read) : [],
      };
      const record = listed.get(slug);
      if (record) repoSizes[projectId] = toRepoSize(record.sizeKB);
    }

    const total = repositories.length;
    const github: GitHubHealth = {
      tokenConfigured: Boolean(GITHUB_PAT),
      status: githubStatus(measured, total),
      stats: GitHubClient.getStats(),
    };
    logger.info(
      `[CodeAnalysis] ${measured} of ${total} repositories read (GitHub ${github.status}, ${github.stats.requests} requests, ${github.stats.failures} failed) in ${Date.now() - startTimestamp}ms`,
    );

    return {
      dependencies,
      repoSizes,
      owners: Object.fromEntries(ecosystemOwners.projectOwners),
      analyzedAt: new Date().toISOString(),
      github,
      measured,
      total,
    };
  }

  /** Test hook — forgets the last result. */
  public static _resetForTests(): void {
    analysisCache.clear();
  }
}

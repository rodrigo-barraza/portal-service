import { sleep } from "@rodrigo-barraza/utilities-library";
import type { ProjectEntry, ServiceStatus } from "../types.ts";
import {
  PROJECTS,
  HEALTH_CHECK_TIMEOUT_MS,
  HEALTH_REFRESH_COOLDOWN_MS,
} from "../config.ts";
import logger from "../utils/logger.ts";
import { DeviceResolver } from "../utils/DeviceResolver.ts";
import { refreshContainers } from "./health/ContainerDirectory.ts";
import {
  currentSurroundings,
  serviceSubject,
} from "./health/HealthSurroundings.ts";
import {
  judgeHealth,
  notProbedReason,
  type HealthSurroundings,
} from "./health/HealthVerdict.ts";
import { describeProbeError } from "./health/ProbeError.ts";
import { runProbe } from "./health/ProbeLimiter.ts";
import {
  probeFieldsFor,
  type ProbeFields,
  type ProbeRecord,
} from "./health/ProbeRecord.ts";

const probes = new Map<string, ProbeRecord>();

// Consecutive fully-failed check rounds per service, used to debounce
// healthy→down transitions (see _checkService).
const consecutiveFailedRounds = new Map<string, number>();

let roundInflight: Promise<ServiceStatus[]> | null = null;
let lastRoundEndedAtMs = 0;
let recheckTimer: ReturnType<typeof setTimeout> | null = null;

// A container action settles a few seconds after Docker acknowledges it.
const POST_ACTION_RECHECK_DELAY_MS = 3_000;

function healthTarget(service: ProjectEntry): string {
  return `${service.url}${service.healthPath || "/"}`;
}

/** A project's registry fields, its latest probe, and the verdict on both. */
function toStatus(
  id: string,
  service: ProjectEntry,
  surroundings: HealthSurroundings,
): ServiceStatus {
  const record = probes.get(id);
  // An answer from an address the registry has since changed says nothing
  // about the new one.
  const probe = record?.target === healthTarget(service) ? record : null;
  const verdict = judgeHealth(
    serviceSubject(id, service),
    probe?.fields ?? null,
    surroundings,
  );

  return {
    id,
    name: service.name,
    url: service.url,
    port: service.port || null,
    environment: service.environment,
    visibility: service.visibility,
    projectType: service.projectType || null,
    description: service.description || null,
    db: service.db || null,
    minioBucket: service.minioBucket || null,
    repo: service.repo || null,
    npmPackage: service.npmPackage || null,
    device: DeviceResolver.deriveHost(service.url, service.device),
    domain: service.domain || null,
    dependsOn: service.dependsOn || [],
    deployTier: service.deployTier ?? null,
    essential: service.essential || false,
    // Lifecycle actions (restart/stop/start/rollback) act on the project's
    // Docker container — only containerized projects have one.
    restartable: Boolean(service.dockerProject),
    dockerProject: service.dockerProject || null,
    // Lets the client open the project's Web Analytics tab without a
    // second lookup against /google-analytics/properties.
    analyticsPropertyId: service.analyticsPropertyId,
    ...verdict,
    ...probeFieldsFor(verdict, probe?.fields ?? null),
  };
}

export default class ServiceRegistryService {
  public static HEALTH_CHECK_RETRIES = 1;
  public static HEALTH_CHECK_RETRY_DELAY_MS = 1500;
  // A healthy service must fail this many consecutive rounds (with retries
  // exhausted each round) before it is reported as down.
  public static UNHEALTHY_AFTER_ROUNDS = 2;

  /** Every project's status, judged now from the latest probes and container list. */
  public static list(): ServiceStatus[] {
    const surroundings = currentSurroundings();
    return Object.entries(PROJECTS).map(([id, service]) =>
      toStatus(id, service, surroundings),
    );
  }

  /**
   * Probe every registered project. Concurrent callers — the 60s loop,
   * `?refresh=true`, post-action rechecks, registry reloads — share one
   * round: overlapping rounds would each count toward the healthy→down
   * debounce and flip a service down after a single real failure.
   */
  public static checkAll(): Promise<ServiceStatus[]> {
    roundInflight ??= ServiceRegistryService._runRound().finally(() => {
      roundInflight = null;
      lastRoundEndedAtMs = Date.now();
    });
    return roundInflight;
  }

  /**
   * A round on a caller's request (`?refresh=true`): joins the running one,
   * and answers from the last one while that is still fresh, so no number
   * of open pages makes the service probe more than every 15 seconds.
   */
  public static async refresh(): Promise<ServiceStatus[]> {
    if (
      !roundInflight &&
      Date.now() - lastRoundEndedAtMs < HEALTH_REFRESH_COOLDOWN_MS
    )
      return ServiceRegistryService.list();
    return ServiceRegistryService.checkAll();
  }

  /**
   * Re-probe shortly after a lifecycle action so the UI sees the new
   * state before the next 60s tick. A burst of actions queues one recheck.
   */
  public static scheduleRecheck(
    delayMs: number = POST_ACTION_RECHECK_DELAY_MS,
  ): void {
    if (recheckTimer) return;
    recheckTimer = setTimeout(() => {
      recheckTimer = null;
      ServiceRegistryService.checkAll().catch(() => {});
    }, delayMs);
    recheckTimer.unref();
  }

  private static async _runRound(): Promise<ServiceStatus[]> {
    const projects = Object.entries(PROJECTS);
    const surroundings = currentSurroundings();
    const probed = projects.filter(
      ([id, service]) =>
        notProbedReason(serviceSubject(id, service), surroundings) === null,
    );

    const [records] = await Promise.all([
      Promise.all(
        probed.map(async ([id, service]): Promise<[string, ProbeRecord]> => [
          id,
          {
            target: healthTarget(service),
            fields: await ServiceRegistryService._checkService(id, service),
          },
        ]),
      ),
      refreshContainers(),
    ]);

    // Projects dropped from the registry, or no longer probed, leave no
    // cached state behind.
    probes.clear();
    for (const [id, record] of records) probes.set(id, record);
    for (const id of consecutiveFailedRounds.keys()) {
      if (!probes.has(id)) consecutiveFailedRounds.delete(id);
    }

    return ServiceRegistryService.list();
  }

  public static async _checkService(
    id: string,
    service: ProjectEntry,
  ): Promise<ProbeFields> {
    let result = await ServiceRegistryService._attemptHealthCheck(service);
    for (
      let retry = 1;
      !result.healthy && retry <= ServiceRegistryService.HEALTH_CHECK_RETRIES;
      retry++
    ) {
      await sleep(ServiceRegistryService.HEALTH_CHECK_RETRY_DELAY_MS);
      result = await ServiceRegistryService._attemptHealthCheck(service);
      if (result.healthy) {
        logger.info(
          `[ServiceRegistry] ${service.name} recovered on retry ${retry}`,
        );
      }
    }

    if (result.healthy) {
      consecutiveFailedRounds.delete(id);
      return result;
    }

    // Debounce healthy→down: one bad round (e.g. a host-wide stall that
    // times out every probe at once) keeps the last healthy status; only
    // UNHEALTHY_AFTER_ROUNDS consecutive failed rounds flip the flag.
    const failedRounds = (consecutiveFailedRounds.get(id) || 0) + 1;
    consecutiveFailedRounds.set(id, failedRounds);

    const previous = probes.get(id);
    if (
      previous?.fields.healthy &&
      previous.target === healthTarget(service) &&
      failedRounds < ServiceRegistryService.UNHEALTHY_AFTER_ROUNDS
    ) {
      logger.warn(
        `[ServiceRegistry] ${service.name} failed round ${failedRounds}/${ServiceRegistryService.UNHEALTHY_AFTER_ROUNDS} (${result.error}) — holding healthy until confirmed`,
      );
      return {
        ...result,
        healthy: true,
        metadata: previous.fields.metadata,
        error: `Unconfirmed failure (${failedRounds}/${ServiceRegistryService.UNHEALTHY_AFTER_ROUNDS}): ${result.error}`,
      };
    }

    return result;
  }

  public static _attemptHealthCheck(
    service: ProjectEntry,
  ): Promise<ProbeFields> {
    const healthUrl = DeviceResolver.toLocalHealthUrl(
      healthTarget(service),
      service.device,
    );

    return runProbe(async () => {
      const start = Date.now();
      try {
        // One deadline for headers AND body — a server that sends headers
        // then stalls the body can't hang the round (and with it every
        // caller sharing the in-flight round).
        const response = await fetch(healthUrl, {
          signal: AbortSignal.timeout(HEALTH_CHECK_TIMEOUT_MS),
          headers: { Accept: "application/json" },
        });
        const responseTimeMs = Date.now() - start;

        let metadata: Record<string, unknown> | null = null;
        try {
          metadata = (await response.json()) as Record<string, unknown>;
        } catch {
          // Not all services return JSON at their health path
        }

        return {
          healthy: response.ok,
          responseTimeMs: response.ok ? responseTimeMs : null,
          metadata,
          error: response.ok ? null : `HTTP ${response.status}`,
          checkedAt: new Date().toISOString(),
        };
      } catch (error: unknown) {
        const errorDetail = describeProbeError(error);
        logger.warn(
          `[ServiceRegistry] ${service.name} unreachable: ${errorDetail}`,
        );
        return {
          healthy: false,
          responseTimeMs: null,
          metadata: null,
          error: errorDetail,
          checkedAt: new Date().toISOString(),
        };
      }
    });
  }

  /** Test hook — forgets every probe and round. */
  public static _resetForTests(): void {
    probes.clear();
    consecutiveFailedRounds.clear();
    roundInflight = null;
    lastRoundEndedAtMs = 0;
  }
}

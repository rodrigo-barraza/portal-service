import type { InfrastructureEntry, InfraStatus } from "../types.ts";
import {
  INFRASTRUCTURE,
  HEALTH_CHECK_TIMEOUT_MS,
  HEALTH_REFRESH_COOLDOWN_MS,
} from "../config.ts";
import logger from "../utils/logger.ts";
import { DeviceResolver } from "../utils/DeviceResolver.ts";
import { probeBesideContainers } from "./health/ContainerDirectory.ts";
import {
  currentSurroundings,
  infrastructureSubject,
  statusesNow,
} from "./health/HealthSurroundings.ts";
import {
  notProbedReason,
  type HealthSurroundings,
} from "./health/HealthVerdict.ts";
import {
  infrastructureTarget,
  probeOf,
} from "./health/InfrastructureProbes.ts";
import { describeProbeError } from "./health/ProbeError.ts";
import { runProbeWithin } from "./health/ProbeLimiter.ts";
import {
  failedProbe,
  healthFields,
  recordProbe,
  type ProbeRecord,
  type ProbeResult,
} from "./health/ProbeRecord.ts";

// Whole-probe deadline: Mongo's takes a connection and three commands,
// each with a deadline of its own.
const PROBE_TIMEOUT_MS = HEALTH_CHECK_TIMEOUT_MS * 2;

const probes = new Map<string, ProbeRecord>();
/** Entries whose last probe was given up on but hasn't ended yet, and when it was sent. */
const unended = new Map<string, number>();
let roundInflight: Promise<InfraStatus[]> | null = null;
let lastRoundEndedAtMs = 0;

function toStatus(
  id: string,
  infra: InfrastructureEntry,
  surroundings: HealthSurroundings,
): InfraStatus {
  return {
    id,
    name: infra.name,
    type: infra.type,
    projectType: infra.projectType || null,
    url: infra.url,
    port: infra.port,
    environment: infra.environment,
    visibility: infra.visibility,
    domain: infra.domain || null,
    device: DeviceResolver.deriveHost(infra.url, infra.device),
    dependsOn: infra.dependsOn || [],
    deployTier: infra.deployTier ?? 0,
    isInfrastructure: true,
    ...healthFields(
      infrastructureSubject(id, infra),
      infrastructureTarget(infra),
      probes.get(id),
      surroundings,
    ),
  };
}

export default class InfrastructureRegistryService {
  /** Every entry's status, judged now from the latest probes and container list. */
  public static list(): InfraStatus[] {
    return statusesNow(INFRASTRUCTURE, toStatus);
  }

  /** Probe every infrastructure entry; concurrent callers share one round. */
  public static checkAll(): Promise<InfraStatus[]> {
    roundInflight ??= InfrastructureRegistryService._runRound().finally(() => {
      roundInflight = null;
      lastRoundEndedAtMs = Date.now();
    });
    return roundInflight;
  }

  /** A round on a caller's request, under ServiceRegistryService.refresh's rules. */
  public static async refresh(): Promise<InfraStatus[]> {
    if (
      !roundInflight &&
      Date.now() - lastRoundEndedAtMs < HEALTH_REFRESH_COOLDOWN_MS
    )
      return InfrastructureRegistryService.list();
    return InfrastructureRegistryService.checkAll();
  }

  private static async _runRound(): Promise<InfraStatus[]> {
    const surroundings = currentSurroundings();
    const probed = Object.entries(INFRASTRUCTURE).filter(
      ([id, infra]) =>
        notProbedReason(infrastructureSubject(id, infra), surroundings) ===
        null,
    );

    const checked = await probeBesideContainers(() =>
      Promise.all(
        probed.map(async ([id, infra]) => ({
          subject: infrastructureSubject(id, infra),
          target: infrastructureTarget(infra),
          result: await InfrastructureRegistryService._checkInfra(id, infra),
        })),
      ),
    );

    probes.clear();
    const round = { before: surroundings, beside: currentSurroundings() };
    for (const { subject, target, result } of checked)
      probes.set(subject.id, recordProbe(subject, target, result, round));
    return InfrastructureRegistryService.list();
  }

  public static async _checkInfra(
    id: string,
    infra: InfrastructureEntry,
  ): Promise<ProbeResult> {
    // One that hangs would otherwise be joined by another every round
    const hangsSinceMs = unended.get(id);
    if (hangsSinceMs !== undefined)
      return { sentAtMs: hangsSinceMs, fields: failedProbe("Timeout") };
    let sentAtMs = Date.now();
    try {
      return await runProbeWithin(PROBE_TIMEOUT_MS, async (signal) => {
        sentAtMs = Date.now();
        unended.set(id, sentAtMs);
        try {
          const metadata = await probeOf(infra).ask(infra, signal);
          return {
            sentAtMs,
            fields: {
              healthy: true,
              responseTimeMs: Date.now() - sentAtMs,
              metadata,
              error: null,
              checkedAt: new Date().toISOString(),
            },
          };
        } finally {
          unended.delete(id);
        }
      });
    } catch (error: unknown) {
      const message = describeProbeError(error);
      logger.warn(`[InfraRegistry] ${infra.name} unreachable: ${message}`);
      return { sentAtMs, fields: failedProbe(message) };
    }
  }

  /** Test hook — forgets every probe and round. */
  public static _resetForTests(): void {
    probes.clear();
    unended.clear();
    roundInflight = null;
    lastRoundEndedAtMs = 0;
  }
}

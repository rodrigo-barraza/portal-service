import { MongoClient } from "mongodb";
import { withTimeout } from "@rodrigo-barraza/utilities-library";
import type { InfrastructureEntry, InfraStatus } from "../types.ts";
import {
  INFRASTRUCTURE,
  HEALTH_CHECK_TIMEOUT_MS,
  HEALTH_REFRESH_COOLDOWN_MS,
  MONGO_URI,
} from "../config.ts";
import logger from "../utils/logger.ts";
import { DeviceResolver } from "../utils/DeviceResolver.ts";
import MinioService from "./MinioService.ts";
import { refreshContainers } from "./health/ContainerDirectory.ts";
import {
  currentSurroundings,
  infrastructureSubject,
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

type InfraProbe = (
  infra: InfrastructureEntry,
) => Promise<Record<string, unknown> | null>;

// Whole-probe deadline. The Mongo probe issues up to three commands and
// the driver's timeouts cover connection setup, not a stalled server — so
// every probe is bounded here, keeping the shared round from hanging.
const PROBE_TIMEOUT_MS = HEALTH_CHECK_TIMEOUT_MS * 2;

const probes = new Map<string, ProbeRecord>();
let roundInflight: Promise<InfraStatus[]> | null = null;
let lastRoundEndedAtMs = 0;

// Persistent health-check client — reconnecting via a fresh MongoClient on
// every 60s sweep costs a full TCP + auth handshake and spams the server's
// connection log. The driver's topology monitoring handles reconnects; on
// command failure we discard the client so the next sweep starts clean.
let healthCheckMongoClient: MongoClient | null = null;

function healthTarget(infra: InfrastructureEntry): string {
  return `${infra.url.replace(/\/+$/, "")}${infra.healthPath || "/"}`;
}

/**
 * Its own probe for a type that has one; any other type is asked over HTTP
 * when the registry names its health path.
 */
function probeOf(infra: InfrastructureEntry): InfraProbe | null {
  return PROBES[infra.type] ?? (infra.healthPath ? checkHttp : null);
}

function neverProbedReason(
  id: string,
  infra: InfrastructureEntry,
  surroundings: HealthSurroundings,
): string | null {
  return (
    notProbedReason(infrastructureSubject(id, infra), surroundings) ??
    (probeOf(infra)
      ? null
      : `Nothing here knows how to check infrastructure of type "${infra.type}"`)
  );
}

function toStatus(
  id: string,
  infra: InfrastructureEntry,
  surroundings: HealthSurroundings,
): InfraStatus {
  const record = probes.get(id);
  // An answer from an address the registry has since changed says nothing
  // about the new one.
  const probe = record?.target === healthTarget(infra) ? record : null;
  const verdict = judgeHealth(
    infrastructureSubject(id, infra),
    probe?.fields ?? null,
    surroundings,
  );
  const neverProbed = neverProbedReason(id, infra, surroundings);
  if (neverProbed) {
    verdict.status = "unmonitored";
    verdict.statusReason = neverProbed;
  }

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
    ...verdict,
    ...probeFieldsFor(verdict, probe?.fields ?? null),
  };
}

async function getHealthCheckMongoClient(): Promise<MongoClient> {
  if (!healthCheckMongoClient) {
    const client = new MongoClient(String(MONGO_URI), {
      serverSelectionTimeoutMS: HEALTH_CHECK_TIMEOUT_MS,
      connectTimeoutMS: HEALTH_CHECK_TIMEOUT_MS,
      maxPoolSize: 2,
    });
    await client.connect();
    healthCheckMongoClient = client;
  }
  return healthCheckMongoClient;
}

async function checkMongo(): Promise<Record<string, unknown>> {
  if (!MONGO_URI) throw new Error("No MONGO_URI configured");

  try {
    const admin = (await getHealthCheckMongoClient()).db("admin");
    await admin.command({ ping: 1 });

    const metadata: Record<string, unknown> = {
      version: null,
      uptime: null,
      connections: null,
      databases: null,
    };

    try {
      const serverStatus = await admin.command({ serverStatus: 1 });
      metadata.version = serverStatus.version;
      metadata.uptime = serverStatus.uptime;
      metadata.connections = serverStatus.connections?.current ?? null;
    } catch {
      // User may lack clusterMonitor / root role — that's fine
    }

    try {
      const dbList = await admin.command({ listDatabases: 1, nameOnly: true });
      metadata.databases = dbList.databases?.length ?? null;
    } catch {
      // Requires listDatabases privilege
    }

    return metadata;
  } catch (error: unknown) {
    // Discard the cached client so the next sweep reconnects from scratch
    await InfrastructureRegistryService.closeHealthCheckClient();
    throw error;
  }
}

async function checkMinio(): Promise<Record<string, unknown>> {
  // Reuses the object-store route's client instead of building one per sweep
  const buckets = await (await MinioService._getClient()).listBuckets();
  return {
    buckets: buckets.length,
    bucketNames: buckets.map((bucket) => bucket.name),
  };
}

async function checkHttp(
  infra: InfrastructureEntry,
): Promise<Record<string, unknown>> {
  const response = await fetch(healthTarget(infra), {
    signal: AbortSignal.timeout(HEALTH_CHECK_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);

  try {
    return (await response.json()) as Record<string, unknown>;
  } catch {
    return { status: "ok" };
  }
}

// Registry infrastructure `type` → health probe.
const PROBES: Record<string, InfraProbe> = {
  database: checkMongo,
  "object-store": checkMinio,
  inference: checkHttp,
};

export default class InfrastructureRegistryService {
  /** Every entry's status, judged now from the latest probes and container list. */
  public static list(): InfraStatus[] {
    const surroundings = currentSurroundings();
    return Object.entries(INFRASTRUCTURE).map(([id, infra]) =>
      toStatus(id, infra, surroundings),
    );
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
      ([id, infra]) => neverProbedReason(id, infra, surroundings) === null,
    );

    const [records] = await Promise.all([
      Promise.all(
        probed.map(async ([id, infra]): Promise<[string, ProbeRecord]> => [
          id,
          {
            target: healthTarget(infra),
            fields: await InfrastructureRegistryService._checkInfra(infra),
          },
        ]),
      ),
      refreshContainers(),
    ]);

    probes.clear();
    for (const [id, record] of records) probes.set(id, record);
    return InfrastructureRegistryService.list();
  }

  public static _checkInfra(infra: InfrastructureEntry): Promise<ProbeFields> {
    return runProbe(async () => {
      const start = Date.now();
      try {
        const metadata = await withTimeout(
          (probeOf(infra) ?? checkHttp)(infra),
          PROBE_TIMEOUT_MS,
          "Timeout",
        );
        return {
          healthy: true,
          responseTimeMs: Date.now() - start,
          metadata,
          error: null,
          checkedAt: new Date().toISOString(),
        };
      } catch (error: unknown) {
        const message = describeProbeError(error);
        logger.warn(`[InfraRegistry] ${infra.name} unreachable: ${message}`);
        return {
          healthy: false,
          responseTimeMs: null,
          metadata: null,
          error: message,
          checkedAt: new Date().toISOString(),
        };
      }
    });
  }

  /** Close the dedicated health-check connection (shutdown, or after a failed probe). */
  public static async closeHealthCheckClient(): Promise<void> {
    const client = healthCheckMongoClient;
    healthCheckMongoClient = null;
    await client?.close().catch(() => {});
  }

  /** Test hook — forgets every probe and round. */
  public static _resetForTests(): void {
    probes.clear();
    roundInflight = null;
    lastRoundEndedAtMs = 0;
  }
}

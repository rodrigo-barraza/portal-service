// ─── Infrastructure Probes ──────────────────────────────────
// How each type of infrastructure is asked whether it works. Mongo and
// MinIO go through a client of their own, which this service's settings
// configure; anything else is asked over HTTP at its registered address.

import { Agent as HttpAgent } from "node:http";
import { Agent as HttpsAgent } from "node:https";
import { Client as MinioClient } from "minio";
import { MongoClient, MongoServerError, type Db } from "mongodb";
import {
  HEALTH_CHECK_TIMEOUT_MS,
  MINIO_ACCESS_KEY,
  MINIO_ENDPOINT,
  MINIO_SECRET_KEY,
  MONGO_URI,
} from "../../config.ts";
import type { InfrastructureEntry } from "../../types.ts";

type Metadata = Record<string, unknown>;

export interface InfrastructureProbe {
  /** Whether it is asked through its own client, whatever address is registered. */
  hasOwnClient: boolean;
  /** Why this service can't ask it, or null when it can. */
  uncheckable: string | null;
  /** Ends soon after the signal aborts, one way or the other. */
  ask: (infra: InfrastructureEntry, signal: AbortSignal) => Promise<Metadata>;
}

export function infrastructureTarget(infra: InfrastructureEntry): string {
  return `${infra.url.replace(/\/+$/, "")}${infra.healthPath || "/"}`;
}

// Persistent client: reconnecting on every 60s sweep costs a full TCP and
// auth handshake and spams the server's connection log. The driver handles
// reconnects; after a failure the client is discarded, so the next sweep
// starts clean.
let mongoClient: MongoClient | null = null;

function mongoAdmin(): Db {
  mongoClient ??= new MongoClient(String(MONGO_URI), {
    serverSelectionTimeoutMS: HEALTH_CHECK_TIMEOUT_MS,
    connectTimeoutMS: HEALTH_CHECK_TIMEOUT_MS,
    // A server that stalls in the middle of a command would otherwise hold
    // it forever, and the client's closing after it.
    socketTimeoutMS: HEALTH_CHECK_TIMEOUT_MS,
    maxPoolSize: 2,
  });
  return mongoClient.db("admin");
}

/** Close the probes' connection (shutdown, or after a failed probe). */
export async function closeProbeClient(): Promise<void> {
  const client = mongoClient;
  mongoClient = null;
  await client?.close().catch(() => {});
}

/** A command the user may lack the role for; null when it was refused. */
async function commandIfAllowed(
  admin: Db,
  command: Metadata,
  signal: AbortSignal,
): Promise<Metadata | null> {
  try {
    return await admin.command(command, { signal });
  } catch (error: unknown) {
    if (error instanceof MongoServerError) return null;
    throw error;
  }
}

async function askMongo(
  _infra: InfrastructureEntry,
  signal: AbortSignal,
): Promise<Metadata> {
  try {
    const admin = mongoAdmin();
    await admin.command({ ping: 1 }, { signal });
    const server = await commandIfAllowed(admin, { serverStatus: 1 }, signal);
    const list = await commandIfAllowed(
      admin,
      { listDatabases: 1, nameOnly: true },
      signal,
    );
    return {
      version: server?.version ?? null,
      uptime: server?.uptime ?? null,
      connections:
        (server?.connections as { current?: number } | undefined)?.current ??
        null,
      databases: (list?.databases as unknown[] | undefined)?.length ?? null,
    };
  } catch (error: unknown) {
    await closeProbeClient();
    throw error;
  }
}

async function askMinio(
  _infra: InfrastructureEntry,
  signal: AbortSignal,
): Promise<Metadata> {
  const endpoint = new URL(String(MINIO_ENDPOINT));
  const useSSL = endpoint.protocol === "https:";
  // Its client can't be told to stop. Taking its connections away does it,
  // so they are this probe's alone and not the storage routes'.
  const connections = useSSL ? new HttpsAgent() : new HttpAgent();
  const stop = () => connections.destroy();
  signal.addEventListener("abort", stop, { once: true });
  try {
    const buckets = await new MinioClient({
      endPoint: endpoint.hostname,
      port: Number(endpoint.port) || (useSSL ? 443 : 80),
      useSSL,
      accessKey: MINIO_ACCESS_KEY || "",
      secretKey: MINIO_SECRET_KEY || "",
      transportAgent: connections,
      retryOptions: { disableRetry: true },
    }).listBuckets();
    return {
      buckets: buckets.length,
      bucketNames: buckets.map((bucket) => bucket.name),
    };
  } finally {
    signal.removeEventListener("abort", stop);
    stop();
  }
}

async function askHttp(infra: InfrastructureEntry): Promise<Metadata> {
  const response = await fetch(infrastructureTarget(infra), {
    signal: AbortSignal.timeout(HEALTH_CHECK_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);

  try {
    return (await response.json()) as Metadata;
  } catch {
    return { status: "ok" };
  }
}

function notSetUp(what: string): string {
  return `This service has no connection to ${what} set up, so it can't check it`;
}

/**
 * The probe of an entry's type. A type without one of its own is asked over
 * HTTP when the registry names its health path.
 */
export function probeOf(
  infra: Pick<InfrastructureEntry, "type" | "healthPath">,
): InfrastructureProbe {
  switch (infra.type) {
    case "database":
      return {
        hasOwnClient: true,
        uncheckable: MONGO_URI ? null : notSetUp("MongoDB"),
        ask: askMongo,
      };
    case "object-store":
      return {
        hasOwnClient: true,
        uncheckable: MINIO_ENDPOINT ? null : notSetUp("MinIO"),
        ask: askMinio,
      };
  }
  return {
    hasOwnClient: false,
    uncheckable:
      infra.type === "inference" || infra.healthPath
        ? null
        : `Nothing here knows how to check infrastructure of type "${infra.type}"`,
    ask: askHttp,
  };
}

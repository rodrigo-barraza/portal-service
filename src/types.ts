// ─── Centralized Types ─────────────────────────────────────

// ── Docker Engine API ──────────────────────────────────────────

export interface ContainerPort {
  ip: string;
  privatePort: number;
  publicPort: number;
  type: string;
}

export interface ContainerMount {
  type: string;
  name: string;
  source: string;
  destination: string;
  mode: string;
  rw: boolean;
}

export interface NetworkInterfaceStats {
  rxBytes: number;
  txBytes: number;
  rxPackets: number;
  txPackets: number;
  rxDropped: number;
  txDropped: number;
  rxErrors: number;
  txErrors: number;
}

export interface ContainerStats {
  id: string;
  name: string;
  image: string;
  state: string;
  status: string;
  created: number;
  command: string;
  ports: ContainerPort[];
  mounts: ContainerMount[];
  labels: Record<string, string>;
  device: string;
  /**
   * Whether the figures below were read. False for a stopped container
   * (`statsError: null`) and for one whose stats call failed (`statsError`
   * says why): its figures are zeroed, not measured.
   */
  statsAvailable: boolean;
  statsError: string | null;
  cpu: { percent: number; cores: number };
  cpuThrottling: {
    periods: number;
    throttledPeriods: number;
    throttledTimeNs: number;
  };
  /**
   * `used` as `docker stats` counts it: without the file cache that is not
   * in active use. `limited`: the limit is the container's own, below the
   * host's RAM.
   */
  memory: { used: number; limit: number; percent: number; limited: boolean };
  memoryDetail: {
    rss: number;
    cache: number;
    /** null where Docker does not report it. */
    swap: number | null;
    maxUsage: number;
    activeAnon: number;
    inactiveAnon: number;
    pgfault: number;
    pgmajfault: number;
  };
  network: {
    rx: number;
    tx: number;
    rxPackets: number;
    txPackets: number;
    rxDropped: number;
    txDropped: number;
    rxErrors: number;
    txErrors: number;
    /** Bytes per second since the previous sample; null without one. */
    rxRate: number | null;
    txRate: number | null;
    interfaces: Record<string, NetworkInterfaceStats>;
  };
  blockIO: { read: number; write: number };
  pids: number;
  /** From `docker inspect`; null when it could not be read. */
  lifecycle: ContainerLifecycle | null;
  /** This service's own container: stop, restart and rollback are refused. */
  protected: boolean;
}

export interface ContainerLifecycle {
  startedAt: string | null;
  finishedAt: string | null;
  /** null while it runs, and for one that never ran. */
  exitCode: number | null;
  oomKilled: boolean;
  restartCount: number;
  restartPolicy: string;
  health: "healthy" | "unhealthy" | "starting" | null;
}

/** How the last look at one Docker host went. */
export interface DeviceReading {
  deviceId: string;
  name: string;
  reachable: boolean;
  error: string | null;
  /** When Docker was last read with success. */
  sampledAt: string | null;
  /** The containers are from an earlier look, not from a current one. */
  stale: boolean;
}

export interface CapacityReading {
  total: number;
  used: number;
  available: number;
  percent: number;
}

export interface SwapReading {
  total: number;
  used: number;
  free: number;
  percent: number;
}

/** What a machine says of itself; null = no reading. */
export interface HostFigures {
  cores: number | null;
  /** Busy share of ALL cores since the previous sample, 0-100. */
  cpuPercent: number | null;
  load: [number, number, number] | null;
  uptimeSeconds: number | null;
  /** Docker's /info (scope "docker") knows the total alone. */
  memory:
    | CapacityReading
    | { total: number; used: null; available: null; percent: null }
    | null;
  /** null also where the machine has no swap. */
  swap: SwapReading | null;
  volume: CapacityReading | null;
  sampledAt: string | null;
}

export interface HostReading extends HostFigures {
  deviceId: string;
  name: string;
  /** "host": read from the machine itself; "docker": from Docker's /info. */
  scope: "host" | "docker";
  reachable: boolean;
  error: string | null;
}

export interface ContainerSnapshot {
  timestamp: string;
  containers: Record<
    string,
    {
      cpu: number;
      memoryUsed: number;
      memoryLimit: number;
      memoryPercent: number;
      blockRead: number;
      blockWrite: number;
      netRx: number;
      netTx: number;
      pids: number;
    }
  >;
}

// ── Registry & Config ──────────────────────────────────────────

export interface ProjectEntry {
  name: string;
  url: string;
  port: number | null;
  healthPath: string;
  environment: string;
  visibility: string;
  projectType: string;
  description: string | null;
  db: string | null;
  minioBucket: string | string[] | null;
  repo: string | null;
  npmPackage: string | null;
  device: string;
  domain: string | null;
  dockerProject: string | null;
  deployTier: number;
  essential: boolean;
  /** Watchdog mode from the registry: "push" (heartbeats), "off" (excluded), null/absent (pull). */
  watchdog?: string | null;
  /** GA4 property id when the project is tracked in Google Analytics. */
  analyticsPropertyId: string | null;
  dependsOn: DependencyRef[];
}

export interface DependencyRef {
  id: string;
  criticality: string;
  /** Where the edge came from: "registry" (hand-declared) or "derived" (computed from db/minioBucket fields). */
  source?: string;
}

export interface EnrichedDependency {
  id: string;
  name: string;
  criticality: string;
  source?: string;
}

export interface InfrastructureEntry {
  name: string;
  type: string;
  projectType: string;
  url: string;
  port: number | null;
  healthPath: string | null;
  environment: string;
  visibility: string;
  device: string;
  domain: string | null;
  deployTier: number;
  /** "off" = never alerted on (it is still probed and shown); null/absent = alerted on. */
  watchdog?: string | null;
  dependsOn: DependencyRef[];
}

export interface DeviceEntry {
  name: string;
  type: string;
  hostname: string;
  os: string;
  sshAlias: string | null;
  dockerBin: string | null;
  dockerApi: string | null;
  notes: string;
}

/**
 * Live hardware specs collected from a device's Docker Engine `/info`
 * endpoint — never declared statically in the registry.
 */
export interface DeviceSpecs {
  cpus: number;
  memoryBytes: number;
  os: string;
  architecture: string;
  dockerVersion: string;
  collectedAt: string;
}

export interface AnalyticsProperty {
  id: string;
  label: string;
  measurementId: string;
  serviceId: string;
  domain: string | null;
}

export interface VaultRegistry {
  projects: VaultRegistryProject[];
  infrastructure: VaultRegistryInfra[];
  devices: VaultRegistryDevice[];
}

export interface VaultRegistryProject {
  id: string;
  label: string;
  url?: string;
  port?: number;
  healthPath?: string;
  visibility?: string;
  projectType?: string;
  description?: string;
  db?: string;
  minioBucket?: string | string[];
  repo?: string;
  npmPackage?: string;
  device?: string;
  domain?: string;
  dockerProject?: string;
  deployTier?: number;
  essential?: boolean;
  watchdog?: string;
  dependsOn?: Array<{ id: string; criticality?: string }>;
  analyticsPropertyId?: string;
  analyticsMeasurementId?: string;
}

export interface VaultRegistryInfra {
  id: string;
  label: string;
  type: string;
  url?: string;
  defaultPort?: number;
  healthPath?: string;
  device?: string;
  domain?: string;
  deployTier?: number;
  watchdog?: string;
}

export interface VaultRegistryDevice {
  id: string;
  label: string;
  type: string;
  hostname?: string;
  os?: string;
  sshAlias?: string;
  dockerBin?: string;
  dockerApi?: string;
  notes?: string;
}

// ── Service Status ─────────────────────────────────────────────

/**
 * - `unknown`: not checked yet, or two entries share an address and
 *   nothing says which of them answers.
 * - `unmonitored`: nothing can or should check it (a library, an address
 *   only its own machine reaches), so it is neither up nor down.
 */
export type HealthStatus = "healthy" | "down" | "unknown" | "unmonitored";

/** The container behind a registry entry, as the entry's own device reports it. */
export interface HealthContainer {
  name: string;
  /** Registry id of the device ("synology"), as in ContainerStats. */
  device: string;
  state: string;
  status: string;
  health: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  exitCode: number | null;
  protected: boolean;
  /** Its device's Docker hasn't been read for a while, so this may be out of date. */
  stale: boolean;
}

export interface HealthVerdict {
  status: HealthStatus;
  /** Plain words for anything but an ordinary healthy answer. */
  statusReason: string | null;
  container: HealthContainer | null;
}

export interface ServiceStatus extends HealthVerdict {
  id: string;
  name: string;
  url: string;
  port: number | null;
  environment: string;
  visibility: string;
  projectType: string | null;
  description: string | null;
  db: string | null;
  minioBucket: string | string[] | null;
  repo: string | null;
  npmPackage: string | null;
  device: string;
  domain: string | null;
  dependsOn: DependencyRef[];
  deployTier: number | null;
  essential: boolean;
  restartable: boolean;
  dockerProject: string | null;
  analyticsPropertyId: string | null;
  healthy: boolean;
  responseTimeMs: number | null;
  metadata: Record<string, unknown> | null;
  error: string | null;
  checkedAt: string | null;
}

export interface InfraStatus extends HealthVerdict {
  id: string;
  name: string;
  type: string;
  projectType: string | null;
  url: string;
  port: number | null;
  environment: string;
  visibility: string;
  domain: string | null;
  device: string;
  dependsOn: DependencyRef[];
  deployTier: number;
  healthy: boolean;
  responseTimeMs: number | null;
  metadata: Record<string, unknown> | null;
  error: string | null;
  checkedAt: string | null;
  isInfrastructure: boolean;
}

// ── Integrations ───────────────────────────────────────────────

export interface IntegrationDef {
  envKey: string;
  provider: string;
  category: string;
  docs: string;
}

export interface IntegrationStatus extends IntegrationDef {
  configured: boolean;
  /**
   * First 8 hex chars of the key's SHA-256 — tells two keys apart (and
   * shows a rotation took) without revealing any of the key. null when
   * the key is not configured.
   */
  fingerprint: string | null;
}

export interface IntegrationCategory {
  category: string;
  integrations: IntegrationStatus[];
  configuredCount: number;
  totalCount: number;
}

// ── Container Metrics ──────────────────────────────────────────

/** One time bucket: averages with their peaks; counters are the last ones read. */
export interface MetricsPoint {
  /** When the bucket's last sample was taken. */
  t: Date;
  cpu: number;
  cpuMax: number;
  mem: number;
  memMax: number;
  memLimit: number;
  netRx: number;
  netTx: number;
  pids: number;
}

export interface MetricsHistoryResult {
  /**
   * Keyed `<device>/<container>` — container names repeat across devices
   * (every host runs its own "portainer", "watchtower", …).
   */
  containers: Record<
    string,
    { container: string; device: string; points: MetricsPoint[] }
  >;
  range: string;
  since?: string;
  /** Width of one point's time bucket. */
  bucketMs: number;
  samples: number;
}

// ─── Docker Stats → ContainerStats ──────────────────────────
// One container's list entry and its raw stats, read into the shape the
// portal serves. Pure: the previous sample is handed in.

import type { ContainerStats, NetworkInterfaceStats } from "../../types.ts";

export type RawRecord = Record<string, unknown>;

/** What the next sample is compared with to get shares and rates. */
export interface CounterSample {
  cpuTotal: number;
  systemTotal: number;
  /** null where the container has no network of its own to count. */
  received: number | null;
  sent: number | null;
  /** Milliseconds, by Docker's clock. */
  at: number;
}

/** The part of ContainerStats that a stats call answers. */
export type ContainerFigures = Pick<
  ContainerStats,
  | "cpu"
  | "cpuThrottling"
  | "memory"
  | "memoryDetail"
  | "network"
  | "blockIO"
  | "pids"
>;

export interface ParseContext {
  /** One that `follows` accepts. */
  previous: CounterSample;
  /** The host's RAM in bytes; null while it is not known. */
  hostMemory?: number | null;
}

// Labels a person reads: which build runs, and which compose service it
// is. The rest (compose's digests and paths, vendors' licence texts) was
// 42 % of a list that is polled every few seconds.
const SERVED_LABELS = [
  "build.time",
  "git.branch",
  "git.sha",
  "com.docker.compose.project",
  "com.docker.compose.service",
  "org.opencontainers.image.source",
  "org.opencontainers.image.version",
];

function record(value: unknown): RawRecord {
  return value && typeof value === "object" ? (value as RawRecord) : {};
}

function numberOf(value: unknown): number {
  return typeof value === "number" ? value : 0;
}

/** The first of `keys` that Docker reported, else null. */
function firstNumber(source: RawRecord, ...keys: string[]): number | null {
  for (const key of keys) {
    const value = source[key];
    if (typeof value === "number") return value;
  }
  return null;
}

function roundPercent(value: number): number {
  return Math.round(value * 100) / 100;
}

export function containerName(entry: RawRecord): string {
  const names = entry.Names as string[] | undefined;
  return (names?.[0] || "unknown").replace(/^\//, "");
}

function servedLabels(labels: unknown): Record<string, string> {
  const all = record(labels) as Record<string, string>;
  return Object.fromEntries(
    SERVED_LABELS.filter((label) => all[label]).map((label) => [
      label,
      all[label],
    ]),
  );
}

/**
 * Memory in use as `docker stats` counts it: usage without the file cache
 * the kernel would drop first. cgroup v1 names it `total_inactive_file`,
 * v2 `inactive_file`. Cache in active use stays counted, on purpose: it is
 * not free to take.
 */
function memoryInUse(memory: RawRecord): number {
  const usage = numberOf(memory.usage);
  const inactive =
    firstNumber(record(memory.stats), "total_inactive_file", "inactive_file") ??
    0;
  return inactive < usage ? usage - inactive : usage;
}

function parseMemory(memory: RawRecord, hostMemory: number | null) {
  const used = memoryInUse(memory);
  // Docker reports the host's RAM as the limit of an unlimited container.
  const limit = numberOf(memory.limit);
  return {
    used,
    limit,
    percent: limit > 0 ? roundPercent((used / limit) * 100) : 0,
    limited: hostMemory !== null && limit > 0 && limit < hostMemory,
  };
}

function parseMemoryDetail(memory: RawRecord) {
  const stats = record(memory.stats);
  return {
    rss: firstNumber(stats, "rss", "anon") ?? 0,
    cache: firstNumber(stats, "cache", "file") ?? 0,
    swap: firstNumber(stats, "swap"),
    maxUsage: numberOf(memory.max_usage),
    activeAnon: numberOf(stats.active_anon),
    inactiveAnon: numberOf(stats.inactive_anon),
    pgfault: numberOf(stats.pgfault),
    pgmajfault: numberOf(stats.pgmajfault),
  };
}

function parseInterface(metrics: RawRecord): NetworkInterfaceStats {
  return {
    rxBytes: numberOf(metrics.rx_bytes),
    txBytes: numberOf(metrics.tx_bytes),
    rxPackets: numberOf(metrics.rx_packets),
    txPackets: numberOf(metrics.tx_packets),
    rxDropped: numberOf(metrics.rx_dropped),
    txDropped: numberOf(metrics.tx_dropped),
    rxErrors: numberOf(metrics.rx_errors),
    txErrors: numberOf(metrics.tx_errors),
  };
}

function parseInterfaces(
  networks: unknown,
): Record<string, NetworkInterfaceStats> {
  return Object.fromEntries(
    Object.entries(record(networks)).map(([name, metrics]) => [
      name,
      parseInterface(record(metrics)),
    ]),
  );
}

function sumInterfaces(
  interfaces: Record<string, NetworkInterfaceStats>,
  key: keyof NetworkInterfaceStats,
): number {
  return Object.values(interfaces).reduce((sum, entry) => sum + entry[key], 0);
}

/** Bytes per second; null without an earlier count and after a reset. */
function rate(
  previous: number | null,
  current: number | null,
  elapsedMs: number,
): number | null {
  if (previous === null || current === null) return null;
  if (elapsedMs <= 0 || current < previous) return null;
  return Math.round(((current - previous) / elapsedMs) * 1000);
}

function parseNetwork(
  networks: unknown,
  sample: CounterSample,
  previous: CounterSample,
): ContainerStats["network"] {
  const interfaces = parseInterfaces(networks);
  const elapsedMs = sample.at - previous.at;
  return {
    rx: sample.received ?? 0,
    tx: sample.sent ?? 0,
    rxPackets: sumInterfaces(interfaces, "rxPackets"),
    txPackets: sumInterfaces(interfaces, "txPackets"),
    rxDropped: sumInterfaces(interfaces, "rxDropped"),
    txDropped: sumInterfaces(interfaces, "txDropped"),
    rxErrors: sumInterfaces(interfaces, "rxErrors"),
    txErrors: sumInterfaces(interfaces, "txErrors"),
    rxRate: rate(previous.received, sample.received, elapsedMs),
    txRate: rate(previous.sent, sample.sent, elapsedMs),
    interfaces,
  };
}

function parseBlockIO(blockStats: RawRecord): { read: number; write: number } {
  const totals = { read: 0, write: 0 };
  const entries = blockStats.io_service_bytes_recursive as
    Array<{ op: string; value: number }> | null | undefined;
  for (const { op, value } of entries ?? []) {
    // cgroup v1 writes "Read", v2 "read"
    const direction = op.toLowerCase();
    if (direction === "read" || direction === "write") {
      totals[direction] += value || 0;
    }
  }
  return totals;
}

/** The share of the machine's time, times its cores, as `docker stats` counts it. */
function parseCpu(
  cpuStats: RawRecord,
  sample: CounterSample,
  previous: CounterSample,
): { percent: number; cores: number } {
  const perCore = record(cpuStats.cpu_usage).percpu_usage as
    number[] | undefined;
  const cores = numberOf(cpuStats.online_cpus) || perCore?.length || 1;
  const share =
    (sample.cpuTotal - previous.cpuTotal) /
    (sample.systemTotal - previous.systemTotal);
  return { percent: roundPercent(share * cores * 100), cores };
}

/** What two samples are compared by: processor time and the clock. */
function processorCounters(cpuStats: RawRecord, read: unknown) {
  const at = Date.parse(String(read ?? ""));
  return {
    cpuTotal: numberOf(record(cpuStats.cpu_usage).total_usage),
    systemTotal: numberOf(cpuStats.system_cpu_usage),
    at: Number.isNaN(at) ? Date.now() : at,
  };
}

export class DockerStatsParser {
  /** The list entry alone: every figure zeroed and none available. */
  public static buildStoppedSkeleton(
    containerDetails: RawRecord,
    deviceId: string,
  ): ContainerStats {
    const ports = (containerDetails.Ports as RawRecord[] | null) || [];
    const mounts = (containerDetails.Mounts as RawRecord[] | null) || [];

    return {
      id: String(containerDetails.Id).substring(0, 12),
      name: containerName(containerDetails),
      image: (containerDetails.Image as string) || "",
      state: (containerDetails.State as string) || "",
      status: (containerDetails.Status as string) || "",
      created: numberOf(containerDetails.Created),
      command: (containerDetails.Command as string) || "",
      ports: ports.map((port) => ({
        ip: (port.IP as string) || "",
        privatePort: numberOf(port.PrivatePort),
        publicPort: numberOf(port.PublicPort),
        type: (port.Type as string) || "",
      })),
      mounts: mounts.map((mount) => ({
        type: (mount.Type as string) || "",
        name: (mount.Name as string) || "",
        source: (mount.Source as string) || "",
        destination: (mount.Destination as string) || "",
        mode: (mount.Mode as string) || "rw",
        rw: (mount.RW as boolean) ?? true,
      })),
      labels: servedLabels(containerDetails.Labels),
      device: deviceId,
      statsAvailable: false,
      statsError: null,
      cpu: { percent: 0, cores: 0 },
      cpuThrottling: { periods: 0, throttledPeriods: 0, throttledTimeNs: 0 },
      memory: { used: 0, limit: 0, percent: 0, limited: false },
      memoryDetail: parseMemoryDetail({}),
      network: {
        rx: 0,
        tx: 0,
        rxPackets: 0,
        txPackets: 0,
        rxDropped: 0,
        txDropped: 0,
        rxErrors: 0,
        txErrors: 0,
        rxRate: null,
        txRate: null,
        interfaces: {},
      },
      blockIO: { read: 0, write: 0 },
      pids: 0,
      lifecycle: null,
      protected: false,
    };
  }

  /**
   * Whether Docker measured anything. For a container that stopped, or
   * began to restart, after it was listed it answers 200 with a name and
   * nothing else, which would read as "0 bytes, 0 %".
   */
  public static hasFigures(rawStats: RawRecord): boolean {
    return (
      numberOf(record(record(rawStats.cpu_stats).cpu_usage).total_usage) > 0 ||
      numberOf(record(rawStats.memory_stats).usage) > 0
    );
  }

  public static counters(rawStats: RawRecord): CounterSample {
    const interfaces = rawStats.networks
      ? parseInterfaces(rawStats.networks)
      : null;
    return {
      ...processorCounters(record(rawStats.cpu_stats), rawStats.read),
      received: interfaces && sumInterfaces(interfaces, "rxBytes"),
      sent: interfaces && sumInterfaces(interfaces, "txBytes"),
    };
  }

  /**
   * The first of the two samples Docker took for this answer; it repeats
   * the processor's counters alone. None (`one-shot`) reads as all zeros.
   */
  public static precedingCounters(rawStats: RawRecord): CounterSample {
    return {
      ...processorCounters(record(rawStats.precpu_stats), rawStats.preread),
      received: null,
      sent: null,
    };
  }

  /** Whether the time from `previous` to `sample` can be measured at all. */
  public static follows(
    sample: CounterSample,
    previous: CounterSample,
  ): boolean {
    return (
      previous.systemTotal > 0 &&
      sample.systemTotal > previous.systemTotal &&
      sample.cpuTotal >= previous.cpuTotal
    );
  }

  public static parseFigures(
    rawStats: RawRecord,
    sample: CounterSample,
    { previous, hostMemory = null }: ParseContext,
  ): ContainerFigures {
    const cpuStats = record(rawStats.cpu_stats);
    const memoryStats = record(rawStats.memory_stats);
    const throttling = record(cpuStats.throttling_data);

    return {
      cpu: parseCpu(cpuStats, sample, previous),
      cpuThrottling: {
        periods: numberOf(throttling.periods),
        throttledPeriods: numberOf(throttling.throttled_periods),
        throttledTimeNs: numberOf(throttling.throttled_time),
      },
      memory: parseMemory(memoryStats, hostMemory),
      memoryDetail: parseMemoryDetail(memoryStats),
      network: parseNetwork(rawStats.networks, sample, previous),
      blockIO: parseBlockIO(record(rawStats.blkio_stats)),
      pids: numberOf(record(rawStats.pids_stats).current),
    };
  }
}

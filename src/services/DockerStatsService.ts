// ─── Docker Stats ───────────────────────────────────────────
// Every Docker host's containers, and the machines themselves. One timer
// takes the figures; a request only makes sure the list is recent. A
// device that does not answer keeps its last reading, marked stale, and
// is asked less and less often.

import { setTimeout as delay } from "node:timers/promises";
import { getErrorMessage, seconds } from "@rodrigo-barraza/utilities-library";
import { HttpError } from "@rodrigo-barraza/utilities-library/service";
import { DEVICES } from "../config.ts";
import type {
  ContainerSnapshot,
  ContainerStats,
  DeviceEntry,
  DeviceReading,
  DeviceSpecs,
  HostFigures,
  HostReading,
} from "../types.ts";
import { createDedupedTtlCache } from "../utils/cache.ts";
import logger from "../utils/logger.ts";
import { describeDockerError } from "../wrappers/DockerErrors.ts";
import ContainerMetricsService, {
  PERSIST_INTERVAL_MS,
} from "./ContainerMetricsService.ts";
import { DeviceCollector } from "./docker/DeviceCollector.ts";
import { limitDockerCalls } from "./docker/DockerCallLimit.ts";
import { DockerSystemHelper } from "./docker/DockerSystemHelper.ts";
import { HostReader } from "./docker/HostReader.ts";

const COLLECT_INTERVAL_MS = seconds(5);
// With nobody looking, a reading every 30 s feeds the stored history.
const IDLE_COLLECT_INTERVAL_MS = seconds(30);
const IDLE_AFTER_MS = seconds(120);
/** Timer drift must not cost a whole interval. */
const TIMER_SLACK_MS = seconds(2);

// How old the list may be before a request asks for a new one, and how
// long the request waits for it: briefly when there is one to show.
const LIST_FRESH_MS = seconds(5);
const LIST_WAIT_MS = seconds(2);
const FIRST_LIST_WAIT_MS = seconds(10);
const STALE_AFTER_MS = seconds(90);

// /system/df walks every image and volume on the disk: 20–30 s on the NAS.
const SYSTEM_INFO_CACHE_TTL_MS = seconds(600);
const SYSTEM_REQUEST_TIMEOUT_MS = seconds(90);
const SYSTEM_RETRY_MS = seconds(120);
// Hardware specs come from the cheap /info call and change rarely.
const DEVICE_SPECS_CACHE_TTL_MS = seconds(300);
const DEVICE_SPECS_TIMEOUT_MS = seconds(5);

const HISTORY_MAX_SAMPLES = 60;

const NO_FIGURES: HostFigures = {
  cores: null,
  cpuPercent: null,
  load: null,
  uptimeSeconds: null,
  memory: null,
  swap: null,
  volume: null,
  sampledAt: null,
};

interface DockerDevice {
  id: string;
  device: DeviceEntry;
}

interface DeviceState {
  collector: DeviceCollector;
  history: ContainerSnapshot[];
  persistedAt: number;
}

const states = new Map<string, DeviceState>();
const hostReader = new HostReader();
// Stale-on-error: a failed call keeps serving the last good answer.
const systemInfoCache = createDedupedTtlCache({ serveStaleOnError: true });
const deviceSpecsCache = createDedupedTtlCache({ serveStaleOnError: true });
const systemFailures = new Map<string, { at: number; error: unknown }>();

let collectorTimer: ReturnType<typeof setInterval> | null = null;
let hostSampledAt = 0;
let lastDemandAt = 0;

function getDockerDevices(deviceId?: string): DockerDevice[] {
  return Object.entries(DEVICES)
    .filter(
      ([id, { dockerApi }]) => dockerApi && (!deviceId || id === deviceId),
    )
    .map(([id, device]) => ({ id, device }));
}

function stateOf(deviceId: string): DeviceState {
  let state = states.get(deviceId);
  if (!state) {
    state = {
      collector: new DeviceCollector(deviceId),
      history: [],
      persistedAt: 0,
    };
    states.set(deviceId, state);
  }
  return state;
}

function collectorOf(deviceId: string): DeviceCollector {
  return stateOf(deviceId).collector;
}

function isIdle(): boolean {
  return Date.now() - lastDemandAt > IDLE_AFTER_MS;
}

function byName(first: ContainerStats, second: ContainerStats): number {
  return first.name.localeCompare(second.name);
}

/** The unix socket belongs to the machine this service runs beside. */
function isLocal(device: DeviceEntry): boolean {
  return device.dockerApi?.startsWith("unix://") ?? false;
}

export default class DockerStatsService {
  /** Every container of the Docker hosts (or of one), by name. */
  public static async getAll(deviceId?: string): Promise<ContainerStats[]> {
    const devices = getDockerDevices(deviceId);
    await Promise.all(devices.map(DockerStatsService._ensureList));
    return devices
      .flatMap(({ id, device }) => collectorOf(id).containers(device))
      .sort(byName);
  }

  /** How the last look at each Docker host went; no Docker call. */
  public static getDeviceReadings(deviceId?: string): DeviceReading[] {
    return getDockerDevices(deviceId).map(({ id, device }) => {
      const { reachable, error, listedAt } = collectorOf(id);
      return {
        deviceId: id,
        name: device.name,
        reachable,
        error,
        sampledAt: listedAt > 0 ? new Date(listedAt).toISOString() : null,
        stale:
          listedAt > 0 &&
          (!reachable || Date.now() - listedAt > STALE_AFTER_MS),
      };
    });
  }

  /** Somebody is looking at the figures: collect at the short interval. */
  public static noteDemand(): void {
    const wasIdle = isIdle();
    lastDemandAt = Date.now();
    if (wasIdle && collectorTimer) DockerStatsService._tick();
  }

  private static async _ensureList({
    id,
    device,
  }: DockerDevice): Promise<void> {
    const collector = collectorOf(id);
    const current = collector.listedAt > collector.expiredAt;
    const age = Date.now() - collector.listedAt;
    if (current && age <= LIST_FRESH_MS) return;
    if (Date.now() < collector.retryAt) return;
    await Promise.race([
      collector.list(device),
      delay(current ? LIST_WAIT_MS : FIRST_LIST_WAIT_MS, undefined, {
        ref: false,
      }),
    ]);
  }

  /** Take one device's figures, and keep them for the charts. */
  public static async _collect(target: DockerDevice): Promise<void> {
    const state = stateOf(target.id);
    const containers = await state.collector.collect(target.device, async () =>
      DockerStatsService._getSpecs(target).then(
        (specs) => specs.memoryBytes || null,
      ),
    );
    if (containers) DockerStatsService._record(target.id, state, containers);
  }

  /** Into the ring buffer, and every 30 s into the stored metrics. */
  private static _record(
    deviceId: string,
    state: DeviceState,
    containers: ContainerStats[],
  ): void {
    const now = Date.now();
    state.history.push({
      timestamp: new Date(now).toISOString(),
      containers: Object.fromEntries(
        containers.map((entry) => [
          entry.name,
          {
            cpu: entry.cpu.percent,
            memoryUsed: entry.memory.used,
            memoryLimit: entry.memory.limit,
            memoryPercent: entry.memory.percent,
            blockRead: entry.blockIO.read,
            blockWrite: entry.blockIO.write,
            netRx: entry.network.rx,
            netTx: entry.network.tx,
            pids: entry.pids,
          },
        ]),
      ),
    });
    if (state.history.length > HISTORY_MAX_SAMPLES) state.history.shift();

    if (now - state.persistedAt < PERSIST_INTERVAL_MS - TIMER_SLACK_MS) return;
    state.persistedAt = now;
    ContainerMetricsService.persistSnapshot(deviceId, containers).catch(
      (error: unknown) => {
        logger.warn(
          `[DockerStats:${deviceId}] Metrics persist failed: ${getErrorMessage(error)}`,
        );
      },
    );
  }

  public static getHistory(
    deviceId?: string,
  ): Record<string, ContainerSnapshot[]> {
    if (deviceId) return { [deviceId]: states.get(deviceId)?.history ?? [] };
    return Object.fromEntries(
      [...states]
        .filter(([, { history }]) => history.length > 0)
        .map(([id, { history }]) => [id, history]),
    );
  }

  /** The containers changed under the last list: the next request takes a new one. */
  public static expireLists(deviceId?: string): void {
    for (const { id } of getDockerDevices(deviceId)) {
      const collector = collectorOf(id);
      collector.expiredAt = Date.now();
      collector.retryAt = 0;
    }
  }

  public static invalidate(deviceId?: string): void {
    DockerStatsService.expireLists(deviceId);
    for (const { id } of getDockerDevices(deviceId)) {
      systemInfoCache.delete(id);
      systemFailures.delete(id);
    }
  }

  /** Start collecting; index.ts stops it on shutdown. */
  public static startCollector(): void {
    if (collectorTimer) return;
    DockerStatsService._tick();
    collectorTimer = setInterval(
      () => DockerStatsService._tick(),
      COLLECT_INTERVAL_MS,
    );
    logger.info(
      `[DockerStats] Collector started: ${getDockerDevices().length} Docker host(s), every ${COLLECT_INTERVAL_MS / 1000}s while watched, else every ${IDLE_COLLECT_INTERVAL_MS / 1000}s`,
    );
  }

  public static stopCollector(): void {
    if (!collectorTimer) return;
    clearInterval(collectorTimer);
    collectorTimer = null;
  }

  /** Look at every device that is due, not still busy, and not backing off. */
  public static _tick(): void {
    const now = Date.now();
    const interval = isIdle() ? IDLE_COLLECT_INTERVAL_MS : COLLECT_INTERVAL_MS;
    const isDue = (last: number) => now - last >= interval - TIMER_SLACK_MS;

    if (isDue(hostSampledAt)) {
      hostSampledAt = now;
      void hostReader.read(0);
    }
    for (const target of getDockerDevices()) {
      const { busy, retryAt, roundAt } = collectorOf(target.id);
      if (busy || now < retryAt || !isDue(roundAt)) continue;
      void DockerStatsService._collect(target);
    }
  }

  // ── Machines ──────────────────────────────────────────────

  private static _getSpecs({ id, device }: DockerDevice): Promise<DeviceSpecs> {
    return deviceSpecsCache.get(id, DEVICE_SPECS_CACHE_TTL_MS, () => {
      const { retryAt, error } = collectorOf(id);
      if (Date.now() < retryAt) throw new Error(error ?? "Docker is away");
      return limitDockerCalls(
        id,
        () =>
          DockerSystemHelper.getSpecsForDevice(device, DEVICE_SPECS_TIMEOUT_MS),
        { urgent: true },
      );
    });
  }

  /**
   * Live hardware specs per Docker-reachable device, keyed by device id.
   * Devices without a reachable dockerApi endpoint are absent from the result.
   */
  public static async getDeviceSpecs(): Promise<Record<string, DeviceSpecs>> {
    const settled = await Promise.allSettled(
      getDockerDevices().map(
        async (target) =>
          [target.id, await DockerStatsService._getSpecs(target)] as const,
      ),
    );
    return Object.fromEntries(
      settled.flatMap((result) =>
        result.status === "fulfilled" ? [result.value] : [],
      ),
    );
  }

  /** The machines themselves, without a walk of Docker's disk. */
  public static getHosts(): Promise<HostReading[]> {
    return Promise.all(
      getDockerDevices().map((target) =>
        isLocal(target.device)
          ? DockerStatsService._readLocalHost(target)
          : DockerStatsService._readRemoteHost(target),
      ),
    );
  }

  private static async _readLocalHost({
    id,
    device,
  }: DockerDevice): Promise<HostReading> {
    const figures = await hostReader.read(COLLECT_INTERVAL_MS);
    const reachable = figures.memory !== null || figures.cores !== null;
    return {
      deviceId: id,
      name: device.name,
      scope: "host",
      reachable,
      error: reachable
        ? null
        : "This machine's own figures cannot be read from here.",
      ...figures,
    };
  }

  private static async _readRemoteHost(
    target: DockerDevice,
  ): Promise<HostReading> {
    const identity = {
      deviceId: target.id,
      name: target.device.name,
      scope: "docker" as const,
    };
    const collector = collectorOf(target.id);
    // Its specs may be cached from before it went away.
    const away = !collector.reachable && collector.retryAt > 0;
    try {
      if (away) throw new Error("away");
      const specs = await DockerStatsService._getSpecs(target);
      const total = specs.memoryBytes;
      return {
        ...identity,
        reachable: true,
        error: null,
        ...NO_FIGURES,
        cores: specs.cpus || null,
        memory: total
          ? { total, used: null, available: null, percent: null }
          : null,
        sampledAt: specs.collectedAt,
      };
    } catch (error: unknown) {
      return {
        ...identity,
        reachable: false,
        error: away ? collector.error : describeDockerError(error),
        ...NO_FIGURES,
      };
    }
  }

  // ── Docker's disk ─────────────────────────────────────────

  /**
   * One device's disk walk: a good answer stands for ten minutes. A failed
   * one is remembered as a failure, so a page that keeps asking does not
   * start walk after walk on a disk that is already too slow.
   */
  private static _walkDisk({
    id,
    device,
  }: DockerDevice): Promise<Record<string, unknown>> {
    return systemInfoCache.get(id, SYSTEM_INFO_CACHE_TTL_MS, async () => {
      const failure = systemFailures.get(id);
      if (failure && Date.now() - failure.at < SYSTEM_RETRY_MS) {
        throw failure.error;
      }
      try {
        const info = await limitDockerCalls(id, () =>
          DockerSystemHelper.getSystemInfoForDevice(
            id,
            device,
            SYSTEM_REQUEST_TIMEOUT_MS,
          ),
        );
        systemFailures.delete(id);
        return info;
      } catch (error: unknown) {
        logger.warn(
          `[DockerStats:${id}] Disk walk failed: ${getErrorMessage(error)}`,
        );
        systemFailures.set(id, { at: Date.now(), error });
        throw error;
      }
    });
  }

  /** One device's disk use, or a 502 that says why there is none. */
  public static async getSystemInfo(
    deviceId: string,
  ): Promise<Record<string, unknown>> {
    const [target] = getDockerDevices(deviceId);
    if (!target) throw new HttpError(`Unknown Docker device: ${deviceId}`, 404);
    try {
      return await DockerStatsService._walkDisk(target);
    } catch (error: unknown) {
      throw new HttpError(
        `Docker's disk use could not be read. ${target.device.name}: ${describeDockerError(error)}`,
        502,
      );
    }
  }

  /** Every device that answered, and a sentence for each that did not. */
  public static async getAllSystemInfo(): Promise<{
    systems: Record<string, unknown>[];
    failures: string[];
  }> {
    const devices = getDockerDevices();
    const settled = await Promise.allSettled(
      devices.map((target) => DockerStatsService._walkDisk(target)),
    );
    const systems: Record<string, unknown>[] = [];
    const failures: string[] = [];
    settled.forEach((result, index) => {
      const { name } = devices[index].device;
      if (result.status === "fulfilled") {
        systems.push({ deviceName: name, ...result.value });
      } else {
        failures.push(`${name}: ${describeDockerError(result.reason)}`);
      }
    });
    if (systems.length === 0 && failures.length > 0) {
      throw new HttpError(
        `Docker's disk use could not be read. ${failures.join(" ")}`,
        502,
      );
    }
    return { systems, failures };
  }
}

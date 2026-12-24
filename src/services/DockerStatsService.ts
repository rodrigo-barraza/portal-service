// ─── Docker Stats ───────────────────────────────────────────
// Every Docker host's containers, and the machines themselves. One timer
// takes the figures, plans the disk walks and keeps the rollback status;
// a request is answered from the last readings, with their age. A device
// that does not answer keeps its last reading, marked stale, and is asked
// less and less often.

import { getErrorMessage, seconds } from "@rodrigo-barraza/utilities-library";
import type {
  ContainerSnapshot,
  ContainerStats,
  DeviceEntry,
  DeviceReading,
  DeviceSpecs,
  HostFigures,
  HostReading,
} from "../types.ts";
import logger from "../utils/logger.ts";
import { describeDockerError } from "../wrappers/DockerErrors.ts";
import ContainerMetricsService, {
  PERSIST_INTERVAL_MS,
} from "./ContainerMetricsService.ts";
import {
  waitAtMost,
  type BackgroundReading,
} from "./docker/BackgroundReading.ts";
import type { DockerTarget } from "./docker/ContainerGuard.ts";
import {
  dockerTargets,
  forgetRemovedDevices,
  isInUse,
  stateOf,
  type DeviceState,
} from "./docker/DeviceStates.ts";
import { DOCKER_NOT_READ_YET } from "./docker/DeviceCollector.ts";
import { allDiskUse, diskUseOf, walkDueDisks } from "./docker/DiskWalks.ts";
import { limitDockerCalls } from "./docker/DockerCallLimit.ts";
import { DockerSystemHelper } from "./docker/DockerSystemHelper.ts";
import { HostReader } from "./docker/HostReader.ts";
import { refreshRollbacks } from "./docker/RollbackAvailability.ts";

const COLLECT_INTERVAL_MS = seconds(5);
// With nobody looking, a reading every 30 s feeds the stored history.
const IDLE_COLLECT_INTERVAL_MS = seconds(30);
const IDLE_AFTER_MS = seconds(120);
/** Timer drift must not cost a whole interval. */
const TIMER_SLACK_MS = seconds(2);

/** An older list is still served, and has a new one taken beside it. */
const LIST_FRESH_MS = seconds(5);
const STALE_AFTER_MS = seconds(90);

// Hardware specs come from the cheap /info call and change rarely.
const SPECS_REFRESH_AFTER_MS = seconds(300);
const SPECS_RETRY_AFTER_MS = seconds(30);
const SPECS_TIMEOUT_MS = seconds(5);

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

const hostReader = new HostReader();

let collectorTimer: ReturnType<typeof setInterval> | null = null;
let hostSampledAt = 0;
let lastDemandAt = 0;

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
  /**
   * Every container of the Docker hosts (or of one), by name, as they were
   * last seen. `newest` is for a caller that misses one: it waits a moment
   * for a list taken now.
   */
  public static async getAll(
    deviceId?: string,
    { newest = false }: { newest?: boolean } = {},
  ): Promise<ContainerStats[]> {
    await Promise.all(
      dockerTargets(deviceId).map((target) =>
        DockerStatsService._refreshList(target, newest),
      ),
    );
    return dockerTargets(deviceId)
      .flatMap((target) => stateOf(target).collector.containers(target.device))
      .sort(byName);
  }

  /** How the last look at each Docker host went; no Docker call. */
  public static getDeviceReadings(deviceId?: string): DeviceReading[] {
    return dockerTargets(deviceId).map((target) => {
      const { reachable, error, listedAt, isOutdated } =
        stateOf(target).collector;
      return {
        deviceId: target.id,
        name: target.device.name,
        reachable,
        error,
        sampledAt: listedAt > 0 ? new Date(listedAt).toISOString() : null,
        stale:
          listedAt > 0 &&
          (!reachable || isOutdated || Date.now() - listedAt > STALE_AFTER_MS),
      };
    });
  }

  /** Somebody is looking at the figures: collect at the short interval. */
  public static noteDemand(): void {
    const wasIdle = isIdle();
    lastDemandAt = Date.now();
    if (wasIdle && collectorTimer) DockerStatsService._tick();
  }

  /**
   * Have a new list taken when the served one is no longer fresh. Nobody
   * waits for it, but for the two cases with nothing true to show: no answer
   * yet, or none since an action.
   */
  private static async _refreshList(
    target: DockerTarget,
    newest: boolean,
  ): Promise<void> {
    const { collector } = stateOf(target);
    const isFresh =
      !collector.isUnanswered &&
      Date.now() - collector.listedAt <= LIST_FRESH_MS;
    if ((isFresh && !newest) || collector.isBackingOff) return;
    const refreshed = collector.list(target.device);
    if (newest || collector.isUnanswered) await waitAtMost(refreshed);
  }

  /** Take one device's figures, and keep them for the charts. */
  public static async _collect(target: DockerTarget): Promise<void> {
    const state = stateOf(target);
    const containers = await state.collector.collect(target.device, async () =>
      DockerStatsService._readHostMemory(target, state),
    );
    // The registry may have given the device another Docker meanwhile.
    if (containers && isInUse(target.id, state)) {
      DockerStatsService._record(target.id, state, containers);
    }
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
    return Object.fromEntries(
      dockerTargets(deviceId)
        .map((target) => [target.id, stateOf(target).history] as const)
        .filter(([, history]) => deviceId || history.length > 0),
    );
  }

  /** The containers were changed: the next request waits a moment for a new list. */
  public static expireLists(deviceId?: string): void {
    for (const target of dockerTargets(deviceId)) {
      stateOf(target).collector.expire();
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
      `[DockerStats] Collector started: ${dockerTargets().length} Docker host(s), every ${COLLECT_INTERVAL_MS / 1000}s while watched, else every ${IDLE_COLLECT_INTERVAL_MS / 1000}s`,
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
    forgetRemovedDevices();
    for (const target of dockerTargets()) {
      const { collector } = stateOf(target);
      if (collector.busy || collector.isBackingOff) continue;
      if (isDue(collector.roundAt)) void DockerStatsService._collect(target);
    }
    refreshRollbacks();
    void walkDueDisks();
  }

  // ── Machines ──────────────────────────────────────────────

  /** A device's specs as last read; a new reading is begun when it is due. */
  private static _specsOf(
    { device }: DockerTarget,
    { specs, collector }: DeviceState,
  ): {
    specs: BackgroundReading<DeviceSpecs>;
    refreshed: Promise<void> | null;
  } {
    const isDue =
      !collector.isBackingOff &&
      specs.isDue(SPECS_REFRESH_AFTER_MS, SPECS_RETRY_AFTER_MS);
    const refreshed = isDue
      ? specs.refresh(() =>
          limitDockerCalls(
            device,
            () =>
              DockerSystemHelper.getSpecsForDevice(device, SPECS_TIMEOUT_MS),
            { urgent: true },
          ),
        )
      : null;
    return { specs, refreshed };
  }

  /** The same for a request: it waits a moment where there are none yet. */
  private static async _awaitSpecs(
    target: DockerTarget,
  ): Promise<BackgroundReading<DeviceSpecs>> {
    const { specs, refreshed } = DockerStatsService._specsOf(
      target,
      stateOf(target),
    );
    if (refreshed && specs.isUnanswered) await waitAtMost(refreshed);
    return specs;
  }

  private static async _readHostMemory(
    target: DockerTarget,
    state: DeviceState,
  ): Promise<number | null> {
    const { specs, refreshed } = DockerStatsService._specsOf(target, state);
    if (specs.readAt === 0) await refreshed;
    return specs.value?.memoryBytes || null;
  }

  /**
   * Hardware specs per Docker-reachable device, keyed by device id. Devices
   * whose Docker has not given any are absent from the result.
   */
  public static async getDeviceSpecs(): Promise<Record<string, DeviceSpecs>> {
    const readings = await Promise.all(
      dockerTargets().map(
        async (target) =>
          [target.id, await DockerStatsService._awaitSpecs(target)] as const,
      ),
    );
    return Object.fromEntries(
      readings.flatMap(([id, { value }]) => (value ? [[id, value]] : [])),
    );
  }

  /** The machines themselves, without a walk of Docker's disk. */
  public static getHosts(): Promise<HostReading[]> {
    return Promise.all(
      dockerTargets().map((target) =>
        isLocal(target.device)
          ? DockerStatsService._readLocalHost(target)
          : DockerStatsService._readRemoteHost(target),
      ),
    );
  }

  private static async _readLocalHost({
    id,
    device,
  }: DockerTarget): Promise<HostReading> {
    const refreshed = hostReader.read(COLLECT_INTERVAL_MS);
    if (!hostReader.last) await waitAtMost(refreshed);
    const figures = hostReader.last ?? NO_FIGURES;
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

  /** Docker's API tells a machine's cores and memory, and nothing of their use. */
  private static async _readRemoteHost(
    target: DockerTarget,
  ): Promise<HostReading> {
    const { collector } = stateOf(target);
    const { value, error } = await DockerStatsService._awaitSpecs(target);
    const identity = {
      deviceId: target.id,
      name: target.device.name,
      scope: "docker" as const,
    };
    // The specs may be from before it went away.
    if (!value || collector.isAway) {
      return {
        ...identity,
        reachable: false,
        error:
          collector.error ??
          (error === null ? DOCKER_NOT_READ_YET : describeDockerError(error)),
        ...NO_FIGURES,
      };
    }
    const total = value.memoryBytes;
    return {
      ...identity,
      reachable: true,
      error: null,
      ...NO_FIGURES,
      cores: value.cpus || null,
      memory: total
        ? { total, used: null, available: null, percent: null }
        : null,
      sampledAt: value.collectedAt,
    };
  }

  // ── Docker's disk ─────────────────────────────────────────

  public static getSystemInfo = diskUseOf;
  public static getAllSystemInfo = allDiskUse;
}

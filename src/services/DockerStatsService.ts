// ─── Docker Stats ───────────────────────────────────────────
// Every Docker host's containers, and the machines themselves. One timer
// takes the figures, plans the disk walks and keeps the rollback status;
// a request is answered from the last readings, with their age, and never
// waits for Docker. A device that does not answer keeps its last reading,
// marked stale, and is asked less and less often.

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
import { waitAtMost } from "./docker/BackgroundReading.ts";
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

/** What a caller of the containers waits for, a moment at most. */
interface ListWaits {
  /** A list taken now, of every device. */
  newest?: boolean;
  /** The first list of a device that was never read, and of no other. */
  first?: boolean;
}

export default class DockerStatsService {
  /**
   * Every container of the Docker hosts (or of one), by name, as they were
   * last seen: none of a device that was never read. Nothing is waited for
   * unless the caller says so.
   */
  public static async getAll(
    deviceId?: string,
    { newest = false, first = false }: ListWaits = {},
  ): Promise<ContainerStats[]> {
    const awaited = dockerTargets(deviceId).flatMap((target) => {
      const isUnread = stateOf(target).collector.listedAt === 0;
      const refreshed = DockerStatsService._refreshList(target, newest);
      return newest || (first && isUnread) ? [refreshed] : [];
    });
    if (awaited.length > 0) await waitAtMost(Promise.all(awaited));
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
    if (wasIdle && collectorTimer) DockerStatsService._takeRounds();
  }

  /** Have a new list taken when the served one is no longer fresh. */
  private static async _refreshList(
    target: DockerTarget,
    newest: boolean,
  ): Promise<void> {
    const { collector } = stateOf(target);
    const isFresh =
      !collector.isUnanswered &&
      Date.now() - collector.listedAt <= LIST_FRESH_MS;
    if ((isFresh && !newest) || collector.isBackingOff) return;
    await collector.list(target.device);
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

  /**
   * The containers were changed: the lists held are stale from now on. Who
   * changed them waits a moment for new ones, so that the next request finds
   * them there.
   */
  public static async renewLists(deviceId?: string): Promise<void> {
    for (const target of dockerTargets(deviceId)) {
      stateOf(target).collector.expire();
    }
    await DockerStatsService.getAll(deviceId, { newest: true });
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

  /** The timer's work. The disks are walked from here alone. */
  public static _tick(): void {
    forgetRemovedDevices();
    DockerStatsService._takeRounds();
    refreshRollbacks();
    void walkDueDisks();
  }

  /** Look at every device that is due, not still busy, and not backing off. */
  private static _takeRounds(): void {
    const now = Date.now();
    const interval = isIdle() ? IDLE_COLLECT_INTERVAL_MS : COLLECT_INTERVAL_MS;
    const isDue = (last: number) => now - last >= interval - TIMER_SLACK_MS;

    if (isDue(hostSampledAt)) {
      hostSampledAt = now;
      void hostReader.read(0);
    }
    for (const target of dockerTargets()) {
      const { collector } = stateOf(target);
      if (collector.busy || collector.isBackingOff) continue;
      if (isDue(collector.roundAt)) void DockerStatsService._collect(target);
    }
  }

  // ── Machines ──────────────────────────────────────────────

  /** Have a device's specs read again when that is due. */
  private static async _refreshSpecs(
    { device }: DockerTarget,
    { specs, collector }: DeviceState,
  ): Promise<void> {
    if (
      collector.isBackingOff ||
      !specs.isDue(SPECS_REFRESH_AFTER_MS, SPECS_RETRY_AFTER_MS)
    ) {
      return;
    }
    await specs.refresh(() =>
      limitDockerCalls(
        device,
        () => DockerSystemHelper.getSpecsForDevice(device, SPECS_TIMEOUT_MS),
        { urgent: true },
      ),
    );
  }

  /** The same for a request, which takes them as last read. */
  private static _specsOf(target: DockerTarget): DeviceState["specs"] {
    const state = stateOf(target);
    void DockerStatsService._refreshSpecs(target, state);
    return state.specs;
  }

  private static async _readHostMemory(
    target: DockerTarget,
    state: DeviceState,
  ): Promise<number | null> {
    const refreshed = DockerStatsService._refreshSpecs(target, state);
    if (state.specs.readAt === 0) await refreshed;
    return state.specs.value?.memoryBytes || null;
  }

  /**
   * Hardware specs per Docker-reachable device, keyed by device id. Devices
   * whose Docker has not given any are absent from the result.
   */
  public static async getDeviceSpecs(): Promise<Record<string, DeviceSpecs>> {
    return Object.fromEntries(
      dockerTargets().flatMap((target) => {
        const { value } = DockerStatsService._specsOf(target);
        return value ? [[target.id, value]] : [];
      }),
    );
  }

  /** The machines themselves, as last read. */
  public static getHosts(): HostReading[] {
    return dockerTargets().map((target) =>
      isLocal(target.device)
        ? DockerStatsService._readLocalHost(target)
        : DockerStatsService._readRemoteHost(target),
    );
  }

  private static _readLocalHost({ id, device }: DockerTarget): HostReading {
    void hostReader.read(COLLECT_INTERVAL_MS);
    const { last } = hostReader;
    const figures = last ?? NO_FIGURES;
    const reachable = figures.memory !== null || figures.cores !== null;
    const reason = last
      ? "This machine's own figures cannot be read from here."
      : "This machine has not been read yet.";
    return {
      deviceId: id,
      name: device.name,
      scope: "host",
      reachable,
      error: reachable ? null : reason,
      ...figures,
    };
  }

  /** Docker's API tells a machine's cores and memory, and nothing of their use. */
  private static _readRemoteHost(target: DockerTarget): HostReading {
    const { collector } = stateOf(target);
    const { value, error } = DockerStatsService._specsOf(target);
    const identity = {
      deviceId: target.id,
      name: target.device.name,
      scope: "docker" as const,
    };
    // The specs may be from before it went away.
    if (!value || collector.isAway) {
      const reason =
        error === null ? DOCKER_NOT_READ_YET : describeDockerError(error);
      return {
        ...identity,
        reachable: false,
        error: collector.isAway ? collector.error : reason,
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

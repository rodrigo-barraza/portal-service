// ─── One Docker Host's Containers ───────────────────────────
// Two readings kept apart: the LIST (which containers there are and their
// states: one quick call) and the FIGURES (one stats call a container,
// which Docker 24.0.2 answers once a second: a round takes some seconds).
// What is served is the newest list with the newest figures, so a stopped
// container shows at once and is never outlived by an older round.

import type { ContainerStats, DeviceEntry } from "../../types.ts";
import { getErrorMessage, seconds } from "@rodrigo-barraza/utilities-library";
import logger from "../../utils/logger.ts";
import {
  DockerClient,
  type DockerCallOptions,
} from "../../wrappers/DockerClient.ts";
import {
  DockerTimeoutError,
  describeDockerError,
} from "../../wrappers/DockerErrors.ts";
import { BackgroundReading } from "./BackgroundReading.ts";
import { LifecycleCache, type ContainerInspect } from "./ContainerLifecycle.ts";
import { inspectPath } from "./ContainerRunning.ts";
import { limitDockerCalls } from "./DockerCallLimit.ts";
import {
  DockerStatsParser,
  containerName,
  type RawRecord,
} from "./DockerStatsParser.ts";
import {
  FiguresReader,
  NOT_READ_YET,
  type DockerGet,
  type Reading,
} from "./FiguresReader.ts";
import {
  confirmOwnContainer,
  isOwnContainer,
  type ContainerIdentity,
} from "./SelfContainer.ts";

const FIRST_RETRY_MS = seconds(30);
const LONGEST_RETRY_MS = seconds(300);
export const DOCKER_NOT_READ_YET = "Docker has not been read yet.";
/** So many in a row, without one answer between them: Docker is stalled. */
const TIMEOUTS_OF_A_STALL = 8;

function identityOf(entry: RawRecord): ContainerIdentity {
  return { id: String(entry.Id), name: containerName(entry) };
}

/** A paused container keeps its processes, and with them its memory. */
function hasProcesses(entry: RawRecord): boolean {
  return entry.State === "running" || entry.State === "paused";
}

/** A fan-out of reads that gives up once Docker has stopped answering. */
function createRound(device: DeviceEntry): DockerGet {
  let timeoutsInARow = 0;
  return <T>(requestPath: string, options?: DockerCallOptions): Promise<T> =>
    limitDockerCalls(device, async () => {
      // Asking for every other container would only add to its load.
      if (timeoutsInARow >= TIMEOUTS_OF_A_STALL) {
        throw new DockerTimeoutError(0);
      }
      try {
        const answer = await DockerClient.dockerGetJson<T>(
          device,
          requestPath,
          options,
        );
        timeoutsInARow = 0;
        return answer;
      } catch (error: unknown) {
        if (error instanceof DockerTimeoutError) timeoutsInARow++;
        throw error;
      }
    });
}

export class DeviceCollector {
  /** After a failure Docker is left alone until then. */
  public retryAt = 0;
  /** When the last round of figures began. */
  public roundAt = 0;

  private readonly deviceId: string;
  private readonly listing = new BackgroundReading<RawRecord[]>();
  private failures = 0;
  private hostMemory: number | null = null;
  private readonly readings = new Map<string, Reading>();
  private readonly figures = new FiguresReader();
  private readonly lifecycles = new LifecycleCache();
  private round: Promise<boolean> | null = null;
  private inspecting: Promise<void> | null = null;

  public constructor(deviceId: string) {
    this.deviceId = deviceId;
  }

  private get entries(): RawRecord[] {
    return this.listing.value ?? [];
  }

  public get busy(): boolean {
    return this.round !== null;
  }

  /** When the served list was asked for; 0 before the first. */
  public get listedAt(): number {
    return this.listing.readAt;
  }

  /** The served list is from before the last action. */
  public get isOutdated(): boolean {
    return this.listing.isOutdated;
  }

  /** Neither a list nor a failure yet, at all or since the last action. */
  public get isUnanswered(): boolean {
    return this.listing.isUnanswered;
  }

  /** The last try failed. */
  public get isAway(): boolean {
    return this.listing.error !== null;
  }

  public get reachable(): boolean {
    return this.listing.readAt > 0 && !this.isAway;
  }

  public get error(): string | null {
    if (this.isAway) return describeDockerError(this.listing.error);
    return this.reachable ? null : DOCKER_NOT_READ_YET;
  }

  /** It is away, and the next try is not due yet. */
  public get isBackingOff(): boolean {
    return Date.now() < this.retryAt;
  }

  /** The newest list with the newest figures. */
  public containers(device: DeviceEntry): ContainerStats[] {
    return this.entries.map((entry) => ({
      ...DockerStatsParser.buildStoppedSkeleton(entry, this.deviceId),
      ...(hasProcesses(entry)
        ? (this.readings.get(String(entry.Id)) ?? NOT_READ_YET)
        : null),
      lifecycle: this.lifecycles.peek(entry),
      protected: isOwnContainer(identityOf(entry), device),
    }));
  }

  /** The image a listed container runs; null when it is not in the list. */
  public imageIdOf(name: string): string | null {
    const entry = this.entries.find((listed) => containerName(listed) === name);
    return entry?.ImageID ? String(entry.ImageID) : null;
  }

  // ── The list ──────────────────────────────────────────────

  /** The containers were changed: the served list is no longer true. */
  public expire(): void {
    this.listing.expire();
    this.retryAt = 0;
  }

  /** Take a new list. Never rejects: see `reachable` and `error`. */
  public list(device: DeviceEntry): Promise<void> {
    return this.listing.refresh(() => this.takeList(device));
  }

  private async takeList(device: DeviceEntry): Promise<RawRecord[]> {
    try {
      const entries = await limitDockerCalls(
        device,
        () =>
          DockerClient.dockerGetJson<RawRecord[]>(
            device,
            "/containers/json?all=true",
          ),
        { urgent: true },
      );
      this.failures = 0;
      this.retryAt = 0;
      this.afterList(device, entries);
      return entries;
    } catch (error: unknown) {
      const wait = Math.min(
        FIRST_RETRY_MS * 2 ** this.failures,
        LONGEST_RETRY_MS,
      );
      this.failures++;
      this.retryAt = Date.now() + wait;
      logger.warn(
        `[DockerStats:${this.deviceId}] Not read (${getErrorMessage(error)}); next try in ${wait / 1000}s`,
      );
      throw error;
    }
  }

  private afterList(device: DeviceEntry, entries: RawRecord[]): void {
    confirmOwnContainer(entries.map(identityOf));
    this.lifecycles.keepOnly(new Set(entries.map((entry) => String(entry.Id))));
    const live = new Set(
      entries.filter(hasProcesses).map((entry) => String(entry.Id)),
    );
    this.figures.keepOnly(live);
    for (const id of this.readings.keys()) {
      if (!live.has(id)) this.readings.delete(id);
    }
    this.inspecting ??= this.inspectChanged(device, entries).finally(() => {
      this.inspecting = null;
    });
  }

  private async inspectChanged(
    device: DeviceEntry,
    entries: RawRecord[],
  ): Promise<void> {
    const get = createRound(device);
    await Promise.all(
      entries
        .filter((entry) => this.lifecycles.isDue(entry))
        .map((entry) =>
          this.lifecycles.refresh(entry, () =>
            get<ContainerInspect>(inspectPath(String(entry.Id))),
          ),
        ),
    );
  }

  // ── The figures ───────────────────────────────────────────

  /**
   * A new list, then the stats of every container with processes. Resolves
   * with the containers a history can take, or with null when the list
   * could not be had. Whatever was not measured is left out, a stopped
   * container too: its zeros would draw a use that nobody read.
   */
  public async collect(
    device: DeviceEntry,
    readHostMemory: () => Promise<number | null>,
  ): Promise<ContainerStats[] | null> {
    this.roundAt = Date.now();
    this.round ??= this.takeRound(device, readHostMemory).finally(() => {
      this.round = null;
    });
    if (!(await this.round)) return null;
    return this.containers(device).filter(
      ({ statsAvailable }) => statsAvailable,
    );
  }

  private async takeRound(
    device: DeviceEntry,
    readHostMemory: () => Promise<number | null>,
  ): Promise<boolean> {
    const [, hostMemory] = await Promise.all([
      this.list(device),
      readHostMemory().catch(() => null),
    ]);
    this.hostMemory = hostMemory ?? this.hostMemory;
    if (!this.reachable) return false;

    const get = createRound(device);
    const live = this.entries.filter(hasProcesses);
    const failed: string[] = [];
    await Promise.all(
      live.map(async (entry) => {
        const reading = await this.figures.read(
          get,
          String(entry.Id),
          this.hostMemory,
        );
        this.readings.set(String(entry.Id), reading);
        if (reading.statsError) failed.push(containerName(entry));
      }),
    );
    if (failed.length > 0) {
      logger.warn(
        `[DockerStats:${this.deviceId}] No figures for ${failed.length} of ${live.length} live containers: ${failed.slice(0, 5).join(", ")}${failed.length > 5 ? ", …" : ""}`,
      );
    }
    return true;
  }
}

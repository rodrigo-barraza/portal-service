// ─── One Docker Host's Containers ───────────────────────────
// Two readings kept apart: the LIST (which containers there are and their
// states: one quick call) and the FIGURES (one stats call a container,
// which Docker 24.0.2 answers once a second: a round takes some seconds).
// What is served is the newest list with the newest figures, so a stopped
// container shows at once and is never outlived by an older round.

import type { ContainerStats, DeviceEntry } from "../../types.ts";
import { getErrorMessage, seconds } from "@rodrigo-barraza/utilities-library";
import logger from "../../utils/logger.ts";
import { DockerClient } from "../../wrappers/DockerClient.ts";
import {
  DockerTimeoutError,
  describeDockerError,
} from "../../wrappers/DockerErrors.ts";
import { LifecycleCache, type ContainerInspect } from "./ContainerLifecycle.ts";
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
/** So many in a row, without one answer between them: Docker is stalled. */
const TIMEOUTS_OF_A_STALL = 8;

function identityOf(entry: RawRecord): ContainerIdentity {
  return { id: String(entry.Id), name: containerName(entry) };
}

/** A fan-out of reads that gives up once Docker has stopped answering. */
function createRound(deviceId: string, device: DeviceEntry): DockerGet {
  let timeoutsInARow = 0;
  return <T>(requestPath: string, timeoutMs?: number): Promise<T> =>
    limitDockerCalls(deviceId, async () => {
      // Asking for every other container would only add to its load.
      if (timeoutsInARow >= TIMEOUTS_OF_A_STALL) {
        throw new DockerTimeoutError(0);
      }
      try {
        const answer = await DockerClient.dockerGetJson<T>(
          device,
          requestPath,
          timeoutMs,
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
  /** When the served list was asked for; 0 before the first. */
  public listedAt = 0;
  /** A list asked for before this moment no longer tells the truth. */
  public expiredAt = 0;
  public reachable = false;
  public error: string | null = "Docker has not been read yet.";
  /** After a failure Docker is left alone until then. */
  public retryAt = 0;
  /** When the last round of figures began. */
  public roundAt = 0;

  private readonly deviceId: string;
  private entries: RawRecord[] = [];
  private failures = 0;
  private hostMemory: number | null = null;
  private readonly readings = new Map<string, Reading>();
  private readonly figures = new FiguresReader();
  private readonly lifecycles = new LifecycleCache();
  private listing: { startedAt: number; done: Promise<void> } | null = null;
  private round: Promise<boolean> | null = null;
  private inspecting: Promise<void> | null = null;

  public constructor(deviceId: string) {
    this.deviceId = deviceId;
  }

  public get busy(): boolean {
    return this.round !== null;
  }

  /** The newest list with the newest figures. */
  public containers(device: DeviceEntry): ContainerStats[] {
    return this.entries.map((entry) => ({
      ...DockerStatsParser.buildStoppedSkeleton(entry, this.deviceId),
      ...(entry.State === "running"
        ? (this.readings.get(String(entry.Id)) ?? NOT_READ_YET)
        : null),
      lifecycle: this.lifecycles.peek(entry),
      protected: isOwnContainer(identityOf(entry), device),
    }));
  }

  // ── The list ──────────────────────────────────────────────

  /**
   * Take a new list, shared by everyone who asks meanwhile. One asked for
   * before an action cannot show what the action did, so it is not shared
   * past it. Never rejects: the outcome is in `reachable` and `error`.
   */
  public async list(device: DeviceEntry): Promise<void> {
    if (this.listing && this.listing.startedAt <= this.expiredAt) {
      await this.listing.done;
    }
    if (!this.listing) {
      const startedAt = Date.now();
      const done = this.takeList(device, startedAt).finally(() => {
        this.listing = null;
      });
      this.listing = { startedAt, done };
    }
    await this.listing.done;
  }

  private async takeList(
    device: DeviceEntry,
    startedAt: number,
  ): Promise<void> {
    try {
      const entries = await limitDockerCalls(
        this.deviceId,
        () =>
          DockerClient.dockerGetJson<RawRecord[]>(
            device,
            "/containers/json?all=true",
          ),
        { urgent: true },
      );
      this.entries = entries;
      this.listedAt = startedAt;
      this.reachable = true;
      this.error = null;
      this.failures = 0;
      this.retryAt = 0;
      this.afterList(device);
    } catch (error: unknown) {
      const wait = Math.min(
        FIRST_RETRY_MS * 2 ** this.failures,
        LONGEST_RETRY_MS,
      );
      this.failures++;
      this.retryAt = Date.now() + wait;
      this.reachable = false;
      this.error = describeDockerError(error);
      logger.warn(
        `[DockerStats:${this.deviceId}] Not read (${getErrorMessage(error)}); next try in ${wait / 1000}s`,
      );
    }
  }

  private afterList(device: DeviceEntry): void {
    confirmOwnContainer(this.entries.map(identityOf));
    this.lifecycles.keepOnly(
      new Set(this.entries.map((entry) => String(entry.Id))),
    );
    const running = new Set(
      this.entries
        .filter((entry) => entry.State === "running")
        .map((entry) => String(entry.Id)),
    );
    this.figures.keepOnly(running);
    for (const id of this.readings.keys()) {
      if (!running.has(id)) this.readings.delete(id);
    }
    this.inspecting ??= this.inspectChanged(device).finally(() => {
      this.inspecting = null;
    });
  }

  private async inspectChanged(device: DeviceEntry): Promise<void> {
    const get = createRound(this.deviceId, device);
    await Promise.all(
      this.entries
        .filter((entry) => this.lifecycles.isDue(entry))
        .map((entry) =>
          this.lifecycles.refresh(entry, () =>
            get<ContainerInspect>(`/containers/${String(entry.Id)}/json`),
          ),
        ),
    );
  }

  // ── The figures ───────────────────────────────────────────

  /**
   * A new list, then the stats of every running container. Resolves with
   * the containers a history can take, or with null when the list could not
   * be had. One without figures is left out: its zeros would draw a dip
   * that never was.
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
    return this.containers(device).filter(({ statsError }) => !statsError);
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

    const get = createRound(this.deviceId, device);
    const running = this.entries.filter((entry) => entry.State === "running");
    const failed: string[] = [];
    await Promise.all(
      running.map(async (entry) => {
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
        `[DockerStats:${this.deviceId}] No figures for ${failed.length} of ${running.length} running containers: ${failed.slice(0, 5).join(", ")}${failed.length > 5 ? ", …" : ""}`,
      );
    }
    return true;
  }
}

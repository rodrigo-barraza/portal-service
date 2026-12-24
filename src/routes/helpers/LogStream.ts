// ─── One Log Request ────────────────────────────────────────
// Carries a container's log from Docker to one client as SSE frames, and
// ends when either side does. Docker can go silent without closing (its
// log drivers hang), and a client can go without a word, so neither is
// waited for without a limit.

import type { ClientRequest } from "node:http";
import type { Response } from "express";
import {
  createSseEmitter,
  initSseResponse,
  startSseHeartbeat,
} from "@rodrigo-barraza/utilities-library/express";
import type { DeviceEntry } from "../../types.ts";
import logger from "../../utils/logger.ts";
import { DockerClient } from "../../wrappers/DockerClient.ts";
import { describeDockerError } from "../../wrappers/DockerErrors.ts";
import { inspectContainer } from "../../services/docker/ContainerRunning.ts";
import { createLineSplitter, shouldIncludeLine } from "./LogFilters.ts";

// Docker mux stream type (1 = stdout, 2 = stderr)
const DOCKER_STREAM_STDERR = 2;

export interface LogStreamLimits {
  /** Docker opens a log at once, and sends a finished one without pauses. */
  answerMs: number;
  /**
   * A followed log may be quiet for long. Past this the response is closed
   * without an `end`: a browser's EventSource that is still there connects
   * again by itself, and one that is gone does not.
   */
  followSilenceMs: number;
  /** Bytes held for a client that has stopped reading. */
  unreadBytes: number;
}

const DEFAULT_LIMITS: LogStreamLimits = {
  answerMs: 20_000,
  followSilenceMs: 15 * 60_000,
  unreadBytes: 8 * 1024 * 1024,
};

export interface LogRequest {
  containerName: string;
  deviceId: string;
  device: DeviceEntry;
  tail: number;
  follow: boolean;
  level: string | null;
  minimumSeverity: number | null;
  search: string | null;
  since: string | null;
  sinceTimestamp: number | null;
}

export class LogStream {
  private readonly response: Response;
  private readonly request: LogRequest;
  private readonly limits: LogStreamLimits;
  private readonly lineSplitter = createLineSplitter();
  private readonly searchTerm: string | null;
  private emitLine: (frame: { line: string; stream: string }) => void =
    () => {};
  private stopHeartbeat: () => void = () => {};
  private silence: ReturnType<typeof setTimeout> | null = null;
  private dockerRequest: ClientRequest | null = null;
  private readonly over = new AbortController();
  private finished = false;
  private totalLines = 0;
  private emittedLines = 0;

  public constructor(
    response: Response,
    request: LogRequest,
    limits: LogStreamLimits = DEFAULT_LIMITS,
  ) {
    this.response = response;
    this.request = request;
    this.limits = limits;
    this.searchTerm = request.search?.toLowerCase() ?? null;
  }

  public async run(): Promise<void> {
    // A client that left before this listener was there sends no "close"
    // any more, and its followed log would be read for ever.
    this.response.on("close", () => this.release());
    if (this.response.destroyed) {
      this.release();
      return;
    }
    initSseResponse(this.response);
    this.emitLine = createSseEmitter(this.response);
    if (this.request.follow) {
      this.stopHeartbeat = startSseHeartbeat(this.response);
    }

    const { request } = this;
    this.writeEvent("connected", {
      container: request.containerName,
      device: request.deviceId,
      deviceName: request.device.name,
      tail: request.tail,
      follow: request.follow,
      level: request.level,
      search: request.search,
      since: request.since,
    });

    // One limit for both questions: how the log is framed, and the log.
    this.waitAtMost(this.limits.answerMs, "Docker did not open the log.");
    const isTty = await this.readsRaw();
    if (this.finished) return;
    try {
      this.dockerRequest = this.open(isTty);
      this.dockerRequest.once("response", () => this.heard());
    } catch (error: unknown) {
      this.fail(error);
    }
  }

  /**
   * TTY containers stream raw output (no stdout/stderr mux framing); the
   * parser must know which mode to use before connecting.
   */
  private async readsRaw(): Promise<boolean> {
    try {
      const { Config } = await inspectContainer(
        this.request.device,
        this.request.containerName,
        { signal: this.over.signal },
      );
      return Config?.Tty === true;
    } catch {
      // Assume non-TTY (the overwhelmingly common case); if Docker refuses
      // the log as well, that is what gets reported.
      return false;
    }
  }

  private open(isTty: boolean): ClientRequest {
    const { request } = this;
    return DockerClient.streamLogs(
      request.device,
      request.containerName,
      {
        stdout: "1",
        stderr: "1",
        tail: String(request.tail),
        follow: request.follow ? "1" : "0",
        timestamps: "1",
        ...(request.sinceTimestamp !== null && {
          since: String(request.sinceTimestamp),
        }),
      },
      isTty,
      (chunk, streamType) => {
        this.heard();
        const source =
          streamType === DOCKER_STREAM_STDERR ? "stderr" : "stdout";
        for (const line of this.lineSplitter.push(source, chunk)) {
          this.takeLine(line, source);
        }
      },
      () => {
        for (const { streamSource, line } of this.lineSplitter.flush()) {
          this.takeLine(line, streamSource);
        }
        this.complete();
      },
      (error) => this.fail(error),
    );
  }

  private takeLine(line: string, source: string): void {
    if (this.finished) return;
    this.totalLines++;
    const { minimumSeverity } = this.request;
    if (
      (minimumSeverity !== null || this.searchTerm !== null) &&
      !shouldIncludeLine(line, minimumSeverity, this.searchTerm)
    ) {
      return;
    }
    this.emittedLines++;
    this.emitLine({ line, stream: source });
    if (this.response.writableLength > this.limits.unreadBytes) {
      logger.warn(
        `[Logs] The reader of ${this.request.containerName} fell too far behind`,
      );
      this.response.destroy();
      this.release();
    }
  }

  /** Docker sent something: start counting its silence again. */
  private heard(): void {
    if (this.finished) return;
    if (this.request.follow) {
      this.waitAtMost(this.limits.followSilenceMs, null);
    } else {
      this.waitAtMost(
        this.limits.answerMs,
        "Docker stopped in the middle of the log.",
      );
    }
  }

  private waitAtMost(milliseconds: number, failure: string | null): void {
    if (this.silence) clearTimeout(this.silence);
    this.silence = setTimeout(() => {
      if (failure) this.end("error", { error: failure });
      else this.close();
    }, milliseconds);
  }

  private complete(): void {
    if (this.finished) return;
    this.writeEvent("meta", {
      totalLines: this.totalLines,
      emittedLines: this.emittedLines,
      filteredOutLines: this.totalLines - this.emittedLines,
      level: this.request.level,
      search: this.request.search,
      since: this.request.since,
    });
    this.end("end", { code: 0 });
  }

  private fail(error: unknown): void {
    // Our own release() of the Docker request surfaces here too.
    if (this.finished) return;
    const reason = describeDockerError(error);
    logger.error(
      `[Logs] ${this.request.containerName}: ${reason} (${error instanceof Error ? error.message : String(error)})`,
    );
    this.end("error", { error: reason });
  }

  private end(event: string, payload: unknown): void {
    if (this.finished) return;
    this.writeEvent(event, payload);
    this.close();
  }

  private close(): void {
    this.release();
    if (!this.response.writableEnded) this.response.end();
  }

  /** Let go of Docker and of the timers, whoever ended first. */
  private release(): void {
    this.finished = true;
    this.over.abort();
    this.stopHeartbeat();
    if (this.silence) clearTimeout(this.silence);
    this.silence = null;
    this.dockerRequest?.destroy();
    this.dockerRequest = null;
  }

  private writeEvent(event: string, payload: unknown): void {
    if (this.finished || this.response.writableEnded) return;
    this.response.write(
      `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`,
    );
  }
}

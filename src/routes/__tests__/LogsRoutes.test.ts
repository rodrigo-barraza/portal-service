// ── /logs against a Docker Engine stand-in on a real unix socket ──
// The way a stream opens, hangs and breaks is the subject here, so the
// HTTP client is the real one.

import { mkdtemp, rm } from "node:fs/promises";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import express from "express";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

const config = vi.hoisted(() => ({
  DEVICES: {} as Record<string, { name: string; dockerApi: string }>,
}));
vi.mock("../../config.ts", () => config);

const stats = vi.hoisted(() => ({
  getAll: vi.fn(),
  getDeviceReadings: vi.fn(),
}));
vi.mock("../../services/DockerStatsService.ts", () => ({ default: stats }));

import type { DeviceEntry } from "../../types.ts";
import { LogStream, type LogRequest } from "../helpers/LogStream.ts";
import logsRouter from "../LogsRoutes.ts";
import { errorHandler } from "../../utils/errors.ts";

type Handler = (request: IncomingMessage, response: ServerResponse) => void;

let folder: string;
let engine: http.Server;
let portal: http.Server;
let base: string;
let answerLogs: Handler;
let answerInspect: Handler;
let logRequestClosed: Promise<void>;
let inspectClosed: Promise<void>;
let limits: ConstructorParameters<typeof LogStream>[2];

const NOTES = { name: "notes", device: "synology", state: "running" };
const line = (text: string) => {
  const frame = Buffer.alloc(8 + text.length);
  frame.writeUInt8(1, 0);
  frame.writeUInt32BE(text.length, 4);
  frame.write(text, 8);
  return frame;
};

beforeAll(async () => {
  folder = await mkdtemp(path.join(os.tmpdir(), "logs-"));
  const socket = path.join(folder, "docker.sock");
  config.DEVICES = {
    synology: { name: "Synology NAS", dockerApi: `unix://${socket}` },
  };
  engine = http.createServer((request, response) => {
    if (request.url?.endsWith("/json")) {
      inspectClosed = new Promise((resolve) => {
        response.on("close", () => resolve());
      });
      answerInspect(request, response);
      return;
    }
    logRequestClosed = new Promise((resolve) => {
      response.on("close", () => resolve());
    });
    answerLogs(request, response);
  });
  await new Promise<void>((resolve) => engine.listen(socket, resolve));

  const app = express();
  app.use("/logs", logsRouter);
  // The same stream with limits short enough to wait for
  app.get("/quick", async (req, res) => {
    const request: LogRequest = {
      containerName: "notes",
      deviceId: "synology",
      device: config.DEVICES.synology as DeviceEntry,
      tail: 10,
      follow: req.query.follow === "1",
      level: null,
      minimumSeverity: null,
      search: null,
      since: null,
      sinceTimestamp: null,
    };
    await new LogStream(res, request, limits).run();
  });
  app.use(errorHandler);
  portal = app.listen(0);
  await new Promise((resolve) => portal.once("listening", resolve));
  base = `http://127.0.0.1:${(portal.address() as AddressInfo).port}`;
});

afterAll(async () => {
  portal.closeAllConnections();
  engine.closeAllConnections();
  portal.close();
  engine.close();
  await rm(folder, { recursive: true });
});

beforeEach(() => {
  limits = { answerMs: 60, followSilenceMs: 60, unreadBytes: 1 << 20 };
  stats.getAll.mockResolvedValue([NOTES]);
  stats.getDeviceReadings.mockReturnValue([]);
  answerInspect = (_, response) =>
    response.end(JSON.stringify({ Config: { Tty: false } }));
});
afterEach(() => void vi.clearAllMocks());

const read = async (requestPath: string) => {
  const response = await fetch(`${base}${requestPath}`);
  return { status: response.status, text: await response.text() };
};

describe("GET /logs/:containerName", () => {
  it("sends the lines, the counts and the end", async () => {
    answerLogs = (_, response) => {
      response.write(line("first ERROR\n"));
      response.end(line("second\n"));
    };
    const { status, text } = await read("/logs/notes?search=error");
    expect(status).toBe(200);
    expect(text).toContain('data: {"line":"first ERROR","stream":"stdout"}');
    expect(text).not.toContain("second");
    expect(text).toContain('"totalLines":2,"emittedLines":1');
    expect(text).toMatch(/event: end\n/);
  });

  it("finds a container whose stats call failed", async () => {
    stats.getAll.mockResolvedValue([
      { ...NOTES, statsAvailable: false, statsError: "Docker said no." },
    ]);
    answerLogs = (_, response) => response.end(line("still here\n"));
    expect((await read("/logs/notes")).text).toContain("still here");
  });

  it("finds a container that is younger than the last list", async () => {
    stats.getAll.mockImplementation(
      async (_device: string, options?: { newest?: boolean }) =>
        options?.newest ? [NOTES] : [],
    );
    answerLogs = (_, response) => response.end(line("just started\n"));
    expect((await read("/logs/notes")).text).toContain("just started");
  });

  it("answers 200 with Docker's reason when Docker refuses the log", async () => {
    answerLogs = (_, response) => {
      response.statusCode = 501;
      response.end(
        JSON.stringify({ message: "logging driver does not support reading" }),
      );
    };
    const { status, text } = await read("/logs/notes?follow=1");
    expect(status).toBe(200);
    expect(text).toContain(
      'event: error\ndata: {"error":"Docker answered: logging driver does not support reading"}',
    );
    expect(text).not.toContain("event: end");
  });

  it("answers 200 with a plain reason when Docker has gone", async () => {
    answerLogs = (request) => request.socket.destroy();
    const { status, text } = await read("/logs/notes");
    expect(status).toBe(200);
    expect(text).toContain('{"error":"Docker closed the connection."}');
  });

  it("tells an unknown container from a Docker that is away", async () => {
    stats.getAll.mockResolvedValue([]);
    expect((await read("/logs/notes")).status).toBe(404);
    stats.getDeviceReadings.mockReturnValue([
      {
        name: "Synology NAS",
        reachable: false,
        error: "Docker did not answer in time.",
      },
    ]);
    expect(await read("/logs/notes")).toEqual({
      status: 502,
      text: '{"error":"Synology NAS: Docker did not answer in time."}',
    });
  });
});

describe("a log that goes silent", () => {
  it("ends with a reason when Docker never opens it", async () => {
    answerLogs = () => {};
    const { text } = await read("/quick");
    expect(text).toContain('{"error":"Docker did not open the log."}');
    await logRequestClosed;
  });

  it("ends with a reason, and in time, when Docker does not say how it is framed", async () => {
    const opened = vi.fn<Handler>();
    answerLogs = opened;
    answerInspect = () => {};
    const { text } = await read("/quick");
    expect(text).toContain('{"error":"Docker did not open the log."}');
    await inspectClosed;
    expect(opened).not.toHaveBeenCalled();
  });

  it("ends with a reason when a finished log stops half way", async () => {
    answerLogs = (_, response) => response.write(line("half\n"));
    const { text } = await read("/quick");
    expect(text).toContain("half");
    expect(text).toContain("Docker stopped in the middle of the log.");
    await logRequestClosed;
  });

  it("closes a quiet followed log so that a browser connects again", async () => {
    answerLogs = (_, response) => response.write(line("quiet from here\n"));
    const { text } = await read("/quick?follow=1");
    expect(text).toContain("quiet from here");
    // Neither event: the page would take the log for finished.
    expect(text).not.toMatch(/event: (end|error)/);
    await logRequestClosed;
  });

  it("keeps a followed log open while lines come", async () => {
    answerLogs = (_, response) => {
      let count = 0;
      const timer = setInterval(() => {
        response.write(line(`line ${++count}\n`));
        if (count === 6) {
          clearInterval(timer);
          response.end();
        }
      }, 25);
    };
    const { text } = await read("/quick?follow=1");
    expect(text).toContain("line 6");
    expect(text).toMatch(/event: end\n/);
  });
});

describe("a client that has gone", () => {
  it("lets go of Docker when it leaves", async () => {
    limits = { ...limits!, followSilenceMs: 60_000 };
    answerLogs = (_, response) => response.write(line("hello\n"));
    const leaving = new AbortController();
    const response = await fetch(`${base}/quick?follow=1`, {
      signal: leaving.signal,
    });
    const reader = response.body!.getReader();
    let text = "";
    while (!text.includes("hello")) {
      text += new TextDecoder().decode((await reader.read()).value);
    }
    leaving.abort();
    await logRequestClosed;
  });

  it("lets go of Docker when it leaves before the log is opened", async () => {
    limits = { ...limits!, answerMs: 60_000 };
    const opened = vi.fn<Handler>();
    answerLogs = opened;
    let ask = () => {};
    const asked = new Promise<void>((resolve) => (ask = resolve));
    answerInspect = () => ask();
    const leaving = new AbortController();
    await fetch(`${base}/quick?follow=1`, { signal: leaving.signal });
    await asked;
    leaving.abort();
    await inspectClosed;
    expect(opened).not.toHaveBeenCalled();
  });

  it("never opens the log when it left before the stream began", async () => {
    // Slow enough that the client is gone before the container is found
    const opened = vi.fn<Handler>();
    answerLogs = opened;
    let answered = () => {};
    const found = new Promise<void>((resolve) => (answered = resolve));
    stats.getAll.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 80));
      setTimeout(answered, 80);
      return [NOTES];
    });
    const leaving = AbortSignal.timeout(20);
    await expect(
      fetch(`${base}/logs/notes?follow=1`, { signal: leaving }),
    ).rejects.toThrow();
    await found;
    expect(opened).not.toHaveBeenCalled();
  });
});

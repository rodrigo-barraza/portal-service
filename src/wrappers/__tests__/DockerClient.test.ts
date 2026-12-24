import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type { DeviceEntry } from "../../types.ts";
import { DockerClient } from "../DockerClient.ts";
import { DockerTimeoutError } from "../DockerErrors.ts";

let folder: string;
let engine: http.Server;
let device: DeviceEntry;
let closed: Promise<void>;
let answer: (response: http.ServerResponse) => void;

beforeAll(async () => {
  folder = await mkdtemp(path.join(os.tmpdir(), "docker-client-"));
  const socket = path.join(folder, "docker.sock");
  device = { name: "NAS", dockerApi: `unix://${socket}` } as DeviceEntry;
  engine = http.createServer((_, response) => {
    closed = new Promise((resolve) => response.on("close", () => resolve()));
    answer(response);
  });
  await new Promise<void>((resolve) => engine.listen(socket, resolve));
});
afterAll(async () => {
  engine.closeAllConnections();
  engine.close();
  await rm(folder, { recursive: true });
});
afterEach(() => void vi.restoreAllMocks());

describe("a call to Docker", () => {
  it("resolves with the answer", async () => {
    answer = (response) => response.end('{"Id":"é"}');
    await expect(
      DockerClient.dockerGetJson(device, "/x", { timeout: 1000 }),
    ).resolves.toEqual({ Id: "é" });
  });

  it("ends at its limit though bytes keep coming", async () => {
    answer = (response) => {
      const timer = setInterval(() => response.write(" "), 10);
      response.on("close", () => clearInterval(timer));
    };
    await expect(
      DockerClient.dockerGet(device, "/x", { timeout: 60 }),
    ).rejects.toBeInstanceOf(DockerTimeoutError);
    await closed;
  });

  it("ends at its limit when no connection is ever made", async () => {
    const request = Object.assign(new EventEmitter(), {
      end: vi.fn(),
      destroy: vi.fn(),
    });
    vi.spyOn(http, "request").mockReturnValue(
      request as unknown as http.ClientRequest,
    );
    await expect(
      DockerClient.dockerGet(device, "/x", { timeout: 20 }),
    ).rejects.toBeInstanceOf(DockerTimeoutError);
    expect(request.destroy).toHaveBeenCalledOnce();
  });

  it("ends when nobody waits for it any more", async () => {
    const leaving = new AbortController();
    answer = () => leaving.abort();
    await expect(
      DockerClient.dockerGet(device, "/x", { signal: leaving.signal }),
    ).rejects.toMatchObject({ name: "AbortError" });
    await closed;
  });
});

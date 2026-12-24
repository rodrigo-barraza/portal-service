import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { HttpError } from "@rodrigo-barraza/utilities-library/service";

const stats = vi.hoisted(() => ({
  noteDemand: vi.fn(),
  getAll: vi.fn(async () => [{ name: "notes" }]),
  getDeviceReadings: vi.fn(() => [{ deviceId: "synology" }]),
  getHosts: vi.fn(() => [{ deviceId: "synology", scope: "host" }]),
  renewLists: vi.fn(),
  getSystemInfo: vi.fn(),
  getAllSystemInfo: vi.fn(),
}));
vi.mock("../../services/DockerStatsService.ts", () => ({ default: stats }));
vi.mock("../../services/MinioService.ts", () => ({ default: {} }));
vi.mock("../../services/ContainerMetricsService.ts", () => ({ default: {} }));

import { errorHandler } from "../../utils/errors.ts";
import { DiskNotMeasuredError } from "../../wrappers/DockerErrors.ts";
import statsRouter from "../StatsRoutes.ts";

let server: Server;
let base: string;

beforeAll(async () => {
  const app = express();
  app.use("/stats", statsRouter);
  app.use(errorHandler);
  server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/stats`;
});
afterAll(() => void server.close());
beforeEach(() => void vi.clearAllMocks());

const get = async (path: string) => {
  const response = await fetch(`${base}${path}`);
  return { response, body: await response.json() };
};

describe("GET /stats", () => {
  it("answers the machines", async () => {
    const { body } = await get("/host");
    expect(body).toEqual({
      hosts: [{ deviceId: "synology", scope: "host" }],
      fetchedAt: expect.any(String),
    });
    expect(stats.noteDemand).toHaveBeenCalledOnce();
  });

  it("answers the containers with how each device was read", async () => {
    const { body } = await get("/containers?device=synology");
    expect(body).toEqual({
      containers: [{ name: "notes" }],
      devices: [{ deviceId: "synology" }],
      fetchedAt: expect.any(String),
    });
    expect(stats.getAll).toHaveBeenCalledWith("synology");
    expect(stats.getDeviceReadings).toHaveBeenCalledWith("synology");
  });

  it("answers the disks as an array, and names a device that failed", async () => {
    stats.getAllSystemInfo.mockReturnValue({
      systems: [{ deviceId: "synology" }],
      failures: ["Workstation 2: Docker refused the connection."],
    });
    const { response, body } = await get("/system");
    expect(body).toEqual([{ deviceId: "synology" }]);
    expect(
      decodeURIComponent(response.headers.get("x-unread-devices") ?? ""),
    ).toBe("Workstation 2: Docker refused the connection.");
  });

  it("answers 503 with a time to come back before the first walk", async () => {
    const pending = () => {
      throw new DiskNotMeasuredError();
    };
    stats.getAllSystemInfo.mockImplementation(pending);
    stats.getSystemInfo.mockImplementation(pending);
    for (const path of ["/system", "/system?device=synology"]) {
      const { response, body } = await get(path);
      expect(response.status).toBe(503);
      expect(response.headers.get("retry-after")).toBe("30");
      expect(body).toEqual({ error: "The disk has not been measured yet." });
    }
  });

  it("answers 502, not an empty list, when no disk could be read", async () => {
    stats.getAllSystemInfo.mockImplementation(() => {
      throw new HttpError("Synology NAS: Docker did not answer in time.", 502);
    });
    const { response, body } = await get("/system");
    expect(response.status).toBe(502);
    expect(body).toEqual({
      error: "Synology NAS: Docker did not answer in time.",
    });
  });
});

describe("POST /stats/invalidate", () => {
  it("answers once the lists are read anew", async () => {
    let finish = () => {};
    stats.renewLists.mockReturnValue(
      new Promise<void>((resolve) => (finish = resolve)),
    );
    let answered = false;
    const request = fetch(`${base}/invalidate`, { method: "POST" }).then(
      (response) => {
        answered = true;
        return response.json();
      },
    );
    await vi.waitFor(() => expect(stats.renewLists).toHaveBeenCalledOnce());
    expect(answered).toBe(false);
    finish();
    await expect(request).resolves.toEqual({ ok: true });
  });
});

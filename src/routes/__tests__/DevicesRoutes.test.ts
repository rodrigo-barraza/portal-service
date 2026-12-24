// ─── /devices ───────────────────────────────────────────────
// A device's entries say the same of their health as /services does.

import express from "express";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

vi.mock("../../services/DockerStatsService.ts", () => ({
  default: {
    getDeviceSpecs: async () => ({}),
    getAll: async () => [
      {
        name: "notes-service",
        device: "synology",
        state: "exited",
        status: "Exited (137) 2 hours ago",
        ports: [],
        lifecycle: null,
        protected: false,
      },
    ],
    getDeviceReadings: () => [
      { deviceId: "synology", sampledAt: new Date().toISOString() },
    ],
  },
}));

const { initializeRegistry } = await import("../../config.ts");
const { default: ServiceRegistryService } =
  await import("../../services/ServiceRegistryService.ts");
const { default: InfrastructureRegistryService } =
  await import("../../services/InfrastructureRegistryService.ts");
const { default: devicesRouter } = await import("../DevicesRoutes.ts");

const realFetch = globalThis.fetch;
let server: Server;
let baseUrl: string;

beforeAll(async () => {
  initializeRegistry({
    projects: [
      {
        id: "notes-service",
        label: "Notes",
        url: "http://10.9.9.2:5612",
        dockerProject: "notes-service",
      },
      { id: "a-library", label: "A library" },
    ],
    infrastructure: [
      { id: "queue", label: "Queue", type: "queue", url: "http://10.9.9.2:1" },
    ],
    devices: [
      { id: "synology", label: "NAS", type: "NAS", hostname: "10.9.9.2" },
    ],
  });
  ServiceRegistryService.HEALTH_CHECK_RETRY_DELAY_MS = 0;
  vi.stubGlobal("fetch", async () => {
    throw new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } });
  });
  await ServiceRegistryService.checkAll();
  await InfrastructureRegistryService.checkAll();
  vi.unstubAllGlobals();

  server = createServer(express().use("/devices", devicesRouter));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => {
  server.close();
});

it("says why an entry is down or not checked, beside the fields it always had", async () => {
  const response = await realFetch(`${baseUrl}/devices`);
  const { devices } = (await response.json()) as {
    devices: Array<{
      services: Array<Record<string, unknown>>;
      infrastructure: Array<Record<string, unknown>>;
    }>;
  };
  const [nas] = devices;
  expect(nas.services).toEqual([
    expect.objectContaining({
      id: "notes-service",
      status: "down",
      statusReason: "Its container stopped 2 hours ago (exit code 137)",
      container: expect.objectContaining({ state: "exited", stale: false }),
      healthy: false,
      responseTimeMs: null,
      error: "Its container stopped 2 hours ago (exit code 137)",
      checkedAt: expect.any(String),
    }),
    expect.objectContaining({
      id: "a-library",
      status: "unmonitored",
      healthy: false,
      checkedAt: null,
    }),
  ]);
  expect(nas.infrastructure).toEqual([
    expect.objectContaining({
      id: "queue",
      status: "unmonitored",
      statusReason:
        'Nothing here knows how to check infrastructure of type "queue"',
      container: null,
      metadata: null,
      healthy: false,
    }),
  ]);
});

// ─── Infrastructure probes ──────────────────────────────────
// Against a server that takes a connection and never says a word: what a
// client may wait on forever has to end when its probe is told to stop.

import { createServer, type AddressInfo, type Socket } from "node:net";
import { Client as MinioClient } from "minio";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import type { InfrastructureEntry } from "../../../types.ts";

vi.mock("../../DockerStatsService.ts", () => ({
  default: { getAll: async () => [], getDeviceReadings: () => [] },
}));

const sockets = new Set<Socket>();
const silentServer = createServer((socket) => {
  sockets.add(socket);
  socket.on("error", () => {});
  socket.resume(); // to hear when the other side closes
  socket.on("close", () => sockets.delete(socket));
});
await new Promise<void>((resolve) =>
  silentServer.listen(0, "127.0.0.1", resolve),
);
const { port } = silentServer.address() as AddressInfo;

// The settings are read once, when config.ts is loaded
vi.stubEnv("MINIO_ENDPOINT", `http://127.0.0.1:${port}`);
vi.stubEnv("MONGO_URI", `mongodb://127.0.0.1:${port}`);
vi.resetModules();
const { probeOf, closeProbeClient } =
  await import("../InfrastructureProbes.ts");
const { default: InfrastructureRegistryService } =
  await import("../../InfrastructureRegistryService.ts");
const config = await import("../../../config.ts");

const store = { type: "object-store", url: "" } as InfrastructureEntry;
const database = { type: "database", url: "" } as InfrastructureEntry;

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

afterAll(async () => {
  await closeProbeClient();
  for (const socket of sockets) socket.destroy();
  silentServer.close();
  vi.unstubAllEnvs();
});

describe("a probe through a client of its own", () => {
  it.each([
    ["MinIO", store],
    ["MongoDB", database],
  ])("ends when told to stop: %s", async (_name, infra) => {
    const startedAt = Date.now();
    await expect(
      probeOf(infra).ask(infra, AbortSignal.timeout(100)),
    ).rejects.toThrow();
    expect(Date.now() - startedAt).toBeLessThan(3_000);
    // Mongo gives up a connection it was still opening at its own time limit
    await vi.waitFor(() => expect(sockets.size).toBe(0), { timeout: 4_000 });
  });

  it("needs this service's settings, not a registered address", () => {
    expect(probeOf(database)).toMatchObject({
      hasOwnClient: true,
      uncheckable: null,
    });
  });
});

describe("a health round with a store that stalls", () => {
  it("answers in time, keeps the stalled probe counted and asks no second one", async () => {
    const infrastructure = [
      { id: "minio", label: "MinIO", type: "object-store" },
      ...Array.from({ length: 12 }, (_, index) => ({
        id: `mail-${index}`,
        label: `Mail ${index}`,
        type: "mail",
        url: `http://10.9.9.2:${8000 + index}`,
        healthPath: "/livez",
      })),
    ];
    config.initializeRegistry({
      projects: [],
      infrastructure,
      devices: [
        { id: "synology", label: "NAS", type: "NAS", hostname: "10.9.9.2" },
      ],
    });

    // A client that ignores being told to stop
    let stalled = 0;
    let end = () => {};
    vi.spyOn(MinioClient.prototype, "listBuckets").mockImplementation(() => {
      stalled++;
      return new Promise((resolve) => {
        end = () => {
          stalled--;
          resolve([]);
        };
      });
    });
    let answering = 0;
    let peak = 0;
    vi.stubGlobal("fetch", async () => {
      answering++;
      peak = Math.max(peak, answering + stalled);
      await new Promise((resolve) => setTimeout(resolve, 2_900));
      answering--;
      return Response.json({});
    });

    vi.useFakeTimers();
    for (let round = 0; round < 2; round++) {
      const answer = InfrastructureRegistryService.checkAll();
      await vi.advanceTimersByTimeAsync(10_000);
      const [minio, mail] = await answer;
      expect(minio).toMatchObject({
        status: "down",
        statusReason: "It doesn't answer in time",
      });
      expect(mail.status).toBe("healthy");
      expect(stalled).toBe(1);
    }
    expect(peak).toBe(8);

    // Once it ended it is asked again
    end();
    await vi.advanceTimersByTimeAsync(0);
    const answer = InfrastructureRegistryService.checkAll();
    await vi.advanceTimersByTimeAsync(10);
    end();
    await vi.advanceTimersByTimeAsync(10_000);
    expect((await answer)[0].status).toBe("healthy");
  });
});

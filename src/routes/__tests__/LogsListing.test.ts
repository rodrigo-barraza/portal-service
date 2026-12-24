// ── GET /logs over the real readings of a slow Docker ──

import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hosts = await vi.hoisted(
  () => import("../../services/docker/__tests__/FakeDockerHosts.ts"),
);
const { NAS, docker, dockerWith, except, hangs, listed } = hosts;

vi.mock("../../config.ts", () => hosts.config);
vi.mock("../../wrappers/DockerClient.ts", () => hosts.dockerClientModule);
vi.mock("../../services/ContainerMetricsService.ts", () => ({
  PERSIST_INTERVAL_MS: 30_000,
  default: { persistSnapshot: async () => {} },
}));
vi.mock("../../services/MinioService.ts", () => ({ default: {} }));

let server: Server;
const names = async (path: string) => {
  const { port } = server.address() as AddressInfo;
  const response = await fetch(`http://127.0.0.1:${port}${path}`);
  const { containers } = (await response.json()) as {
    containers: Array<{ name: string }>;
  };
  return containers.map(({ name }) => name);
};

beforeEach(async () => {
  vi.resetModules();
  hosts.reset();
  const app = express();
  app.use("/logs", (await import("../LogsRoutes.ts")).default);
  app.use("/stats", (await import("../StatsRoutes.ts")).default);
  server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
});
afterEach(() => {
  vi.useRealTimers();
  server.close();
});

describe("GET /logs", () => {
  it("waits for the first list of a Docker, which /stats does not", async () => {
    let answer = () => {};
    const first = new Promise((resolve) => {
      answer = () => resolve([listed("notes")]);
    });
    docker.answers[NAS] = except(
      "/containers/json",
      () => first,
      dockerWith([listed("notes")]),
    );
    const listing = names("/logs");
    await expect(names("/stats/containers")).resolves.toEqual([]);
    answer();
    await expect(listing).resolves.toEqual(["notes"]);
  });

  it("does not wait for one that was read before", async () => {
    docker.answers[NAS] = dockerWith([listed("notes")]);
    await names("/logs");
    docker.answers[NAS] = hangs;
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 60_000 });
    const startedAt = performance.now();
    await expect(names("/logs")).resolves.toEqual(["notes"]);
    expect(performance.now() - startedAt).toBeLessThan(1000);
    expect(hosts.countCalls(`${NAS} /containers/json`)).toBe(2);
  });
});

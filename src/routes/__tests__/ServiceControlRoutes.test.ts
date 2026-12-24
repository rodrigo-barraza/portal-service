import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import express from "express";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

vi.mock("../../config.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config.ts")>()),
  PROJECTS: {
    "api-service": { name: "API", dockerProject: "api-service", device: "nas" },
    "web-client": { name: "Web", dockerProject: "web-client", device: "nas" },
    "remote-bot": {
      name: "Bot",
      dockerProject: "remote-bot",
      device: "laptop",
    },
    "docs-library": { name: "Docs", dockerProject: null, device: "nas" },
  },
}));

vi.mock("../../services/docker/ContainerActions.ts", () => ({
  CONTAINER_ACTIONS: [],
  runContainerAction: vi.fn(),
  resolveDockerDevice: (deviceId: string) =>
    deviceId === "nas"
      ? { id: "nas", device: { dockerApi: "http://nas" } }
      : null,
}));

const held = vi.hoisted(() => ({ inspection: Promise.resolve() }));
vi.mock("../../services/docker/ImageTags.ts", () => ({
  getPreviousImage: vi.fn(async (_device: unknown, image: string) => {
    await held.inspection;
    if (image === "web-client") throw new Error("inspect timed out");
    return {
      tag: `${image}:previous`,
      created: null,
      size: 1,
      gitSha: "abc",
      gitBranch: null,
      buildTime: null,
    };
  }),
}));

const { default: serviceControlRouter } =
  await import("../ServiceControlRoutes.ts");
const { errorHandler } = await import("../../utils/errors.ts");

let server: Server;
let base: string;

beforeAll(async () => {
  const app = express();
  app.use("/services", serviceControlRouter);
  app.use(errorHandler);
  server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => {
  server.close();
});

const getJson = async (path: string) => {
  const response = await fetch(`${base}${path}`);
  const body = (await response.json()) as Record<
    string,
    { available: boolean }
  >;
  return { status: response.status, body };
};

describe("GET /services/rollback-status", () => {
  it("answers at once, while Docker still inspects the images", async () => {
    const inspected = Promise.withResolvers<void>();
    held.inspection = inspected.promise;
    const unread = {
      available: false,
      reason: "The previous image has not been read yet",
    };
    const { body } = await getJson("/services/rollback-status");
    expect(body).toMatchObject({ "api-service": unread, "web-client": unread });
    expect(
      (await getJson("/services/api-service/rollback-status")).body,
    ).toEqual(unread);
    inspected.resolve();
  });

  it("answers every containerized project in one response, keyed by id", async () => {
    const body = await vi.waitFor(async () => {
      const answer = await getJson("/services/rollback-status");
      expect(answer.body["api-service"].available).toBe(true);
      return answer.body;
    });
    expect(Object.keys(body).sort()).toEqual([
      "api-service",
      "remote-bot",
      "web-client",
    ]);
    expect(body["api-service"]).toMatchObject({
      available: true,
      device: "nas",
      previousImage: { tag: "api-service:previous" },
    });
    // One failing inspect degrades that project only, never the whole batch.
    expect(body["web-client"]).toEqual({
      available: false,
      reason: "The previous image could not be read",
    });
    expect(body["remote-bot"]).toEqual({
      available: false,
      reason: "No Docker API configured",
    });
  });
});

describe("GET /services/:id/rollback-status", () => {
  it("answers one project with the same shape", async () => {
    await vi.waitFor(async () =>
      expect(
        (await getJson("/services/api-service/rollback-status")).body,
      ).toMatchObject({ available: true, service: "API" }),
    );
  });

  it("404s an unknown project", async () => {
    const { status } = await getJson("/services/nope/rollback-status");
    expect(status).toBe(404);
  });
});

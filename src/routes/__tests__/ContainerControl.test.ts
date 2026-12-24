// ── The container actions by both of their roads ──
// /services/:id/… and /containers/:name/… against one fake Docker: the
// refusals must hold whichever way a request comes in.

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
import { engine } from "../../services/docker/__tests__/FakeDockerEngine.ts";

vi.mock("../../wrappers/DockerClient.ts", async () => {
  const { fakeDockerModule } =
    await import("../../services/docker/__tests__/FakeDockerEngine.ts");
  return fakeDockerModule;
});
vi.mock("../../config.ts", () => ({
  DEVICES: {
    synology: { name: "NAS", dockerApi: "unix:///docker.sock" },
  },
  PROJECTS: {
    "portal-service": {
      name: "Portal API",
      dockerProject: "portal-service",
      device: "synology",
    },
    notes: {
      name: "Notes",
      dockerProject: "notes-service",
      device: "synology",
    },
  },
}));
const expireLists = vi.hoisted(() => vi.fn());
vi.mock("../../services/DockerStatsService.ts", () => ({
  default: { expireLists },
}));
vi.mock("../../services/ServiceRegistryService.ts", () => ({
  default: { scheduleRecheck: vi.fn() },
}));
vi.mock("../../services/ScreenshotService.ts", () => ({ default: {} }));

import { resetOwnContainer } from "../../services/docker/SelfContainer.ts";
import { errorHandler } from "../../utils/errors.ts";
import containersRouter from "../ContainersRoutes.ts";
import serviceControlRouter from "../ServiceControlRoutes.ts";

let server: Server;
let base: string;

beforeAll(async () => {
  const app = express();
  app.use("/services", serviceControlRouter);
  app.use("/containers", containersRouter);
  app.use(errorHandler);
  server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => void server.close());

beforeEach(() => {
  engine.reset();
  resetOwnContainer([]);
  engine.add({ name: "portal-service", image: "sha" });
  engine.add({ name: "notes-service", image: "sha" });
  expireLists.mockClear();
});

const post = async (path: string) => {
  const response = await fetch(`${base}${path}`, { method: "POST" });
  return { status: response.status, body: await response.json() };
};

describe("the portal's own container", () => {
  it.each([
    "/services/portal-service/stop",
    "/services/portal-service/restart",
    "/services/portal-service/rollback",
    "/containers/portal-service/stop?device=synology",
    "/containers/portal-service/restart?device=synology",
  ])("answers 409 to POST %s", async (path) => {
    expect(await post(path)).toEqual({
      status: 409,
      body: {
        error: expect.stringMatching(/^This is the portal's own service/),
      },
    });
    expect(engine.calls.every((call) => call.startsWith("GET"))).toBe(true);
    expect(engine.find("portal-service")?.running).toBe(true);
  });
});

describe("what an action leaves to be read again", () => {
  it("is the list and what can be rolled back, by either road", async () => {
    const offered = async () => {
      const response = await fetch(`${base}/services/notes/rollback-status`);
      return ((await response.json()) as { available: boolean }).available;
    };
    engine.images.set("sha-old", { config: {} });
    expect(await offered()).toBe(false);
    engine.tags.set("notes-service:previous", "sha-old");
    expect(await offered()).toBe(false);
    await post("/containers/notes-service/restart?device=synology");
    expect(await offered()).toBe(true);
    engine.tags.delete("notes-service:previous");
    await post("/services/notes/restart");
    expect(await offered()).toBe(false);
    expect(expireLists.mock.calls).toEqual([["synology"], ["synology"]]);
  });
});

describe("two roads to one container", () => {
  it("share the lock", async () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    engine.before = (call) => (call.endsWith("/stop") ? held : undefined);

    const first = post("/services/notes/stop");
    await vi.waitFor(() =>
      expect(engine.calls.some((call) => call.endsWith("/stop"))).toBe(true),
    );
    for (const path of [
      "/containers/notes-service/start?device=synology",
      "/services/notes/rollback",
    ]) {
      expect(await post(path)).toEqual({
        status: 409,
        body: {
          error:
            "A stop of this container is still running. Try again when it has finished.",
        },
      });
    }

    release();
    expect(await first).toEqual({
      status: 200,
      body: {
        success: true,
        service: "Notes",
        device: "synology",
        message: "Container stopped",
      },
    });
    expect(expireLists).toHaveBeenCalledWith("synology");
  });
});

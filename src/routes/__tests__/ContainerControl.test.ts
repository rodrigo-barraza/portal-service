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
const renewLists = vi.hoisted(() => vi.fn());
vi.mock("../../services/DockerStatsService.ts", () => ({
  default: { renewLists },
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
  renewLists.mockClear();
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

describe("what an action reads anew before it answers", () => {
  const rollbackStatus = async () => {
    const response = await fetch(`${base}/services/notes/rollback-status`);
    return (await response.json()) as { available: boolean; reason?: string };
  };

  beforeEach(async () => {
    engine.images.set("sha-old", { config: {} });
    await vi.waitFor(async () =>
      expect((await rollbackStatus()).reason).toBe("No previous image found"),
    );
  });

  it("is the list and what can be rolled back, by either road", async () => {
    engine.tags.set("notes-service:previous", "sha-old");
    expect((await rollbackStatus()).available).toBe(false);
    await post("/containers/notes-service/restart?device=synology");
    expect((await rollbackStatus()).available).toBe(true);

    engine.tags.delete("notes-service:previous");
    expect((await rollbackStatus()).available).toBe(true);
    // One that is refused, too
    expect((await post("/services/notes/rollback")).status).toBe(400);
    expect((await rollbackStatus()).available).toBe(false);
    expect(renewLists.mock.calls).toEqual([["synology"], ["synology"]]);
  });

  it("does not keep the answer back for long", async () => {
    renewLists.mockReturnValueOnce(new Promise(() => {}));
    const startedAt = Date.now();
    expect((await post("/services/notes/restart")).status).toBe(200);
    const tookMs = Date.now() - startedAt;
    expect(tookMs).toBeGreaterThan(1400);
    expect(tookMs).toBeLessThan(2500);
    // What was read before the action is not offered meanwhile
    expect((await rollbackStatus()).reason).toBe(
      "The previous image has not been read yet",
    );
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
    expect(renewLists).toHaveBeenCalledWith("synology");
  });
});

import { beforeEach, describe, expect, it, vi } from "vitest";
import { engine, fakeDevice as device } from "./FakeDockerEngine.ts";

vi.mock("../../../wrappers/DockerClient.ts", async () => {
  const { fakeDockerModule } = await import("./FakeDockerEngine.ts");
  return fakeDockerModule;
});
vi.mock("../../../config.ts", () => ({ DEVICES: {}, PROJECTS: {} }));
// The pause before a start is believed
vi.mock("node:timers/promises", () => ({ setTimeout: async () => {} }));

import { runContainerAction } from "../ContainerActions.ts";
import { withContainer } from "../ContainerGuard.ts";
import { resetOwnContainer } from "../SelfContainer.ts";

const nas = { id: "synology", device };
const changes = () => engine.calls.filter((call) => !call.startsWith("GET"));

beforeEach(() => {
  engine.reset();
  resetOwnContainer([]);
  engine.add({ name: "portal-service", image: "sha" });
  engine.add({ name: "notes-service", image: "sha" });
});

describe("the service's own container", () => {
  it.each(["stop", "restart"] as const)("refuses to %s it", async (action) => {
    await expect(
      runContainerAction(nas, "portal-service", action),
    ).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringMatching(/the portal's own service/),
    });
    expect(changes()).toEqual([]);
  });

  it("refuses to roll it back", async () => {
    const run = vi.fn();
    await expect(
      withContainer(nas, "portal-service", "rollback", run),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(run).not.toHaveBeenCalled();
  });

  it("is not fooled by an id in the place of the name", async () => {
    const own = engine.find("portal-service")!;
    await expect(
      runContainerAction(nas, own.id.slice(0, 12), "stop"),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(own.running).toBe(true);
  });

  it("goes by the id it runs under, not by the usual name", async () => {
    const own = engine.add({ name: "portal-blue", image: "sha" });
    resetOwnContainer([own.id]);
    await expect(
      runContainerAction(nas, "portal-blue", "stop"),
    ).rejects.toMatchObject({ statusCode: 409 });
  });

  it("stops one of the same name on another machine", async () => {
    const other = {
      id: "workstation2",
      device: { ...device, dockerApi: "tcp://192.0.2.1:2375" },
    };
    await expect(
      runContainerAction(other, "portal-service", "stop"),
    ).resolves.toBe("Container stopped");
  });
});

describe("one action at a time", () => {
  it("refuses a second action until the first has finished", async () => {
    let finish = () => {};
    const first = withContainer(
      nas,
      "notes-service",
      "rollback",
      () => new Promise<void>((resolve) => (finish = resolve)),
    );
    const { id } = engine.find("notes-service")!;
    await vi.waitFor(() =>
      expect(
        runContainerAction(nas, "notes-service", "stop"),
      ).rejects.toMatchObject({
        statusCode: 409,
        message: expect.stringMatching(/A rollback of this container/),
      }),
    );
    // By id, and while the rollback has moved the name away
    await expect(runContainerAction(nas, id, "start")).rejects.toMatchObject({
      statusCode: 409,
    });
    engine.find("notes-service")!.name = "notes-service-rollback-old";
    await expect(
      runContainerAction(nas, "notes-service", "stop"),
    ).rejects.toMatchObject({ statusCode: 409 });
    engine.find(id)!.name = "notes-service";

    finish();
    await first;
    await expect(
      runContainerAction(nas, "notes-service", "stop"),
    ).resolves.toBe("Container stopped");
  });

  it("keeps others off what an action adds to its lock, until it ends", async () => {
    const added = engine.add({ name: "notes-service-new", image: "sha" });
    let finish = () => {};
    const rollback = withContainer(
      nas,
      "notes-service",
      "rollback",
      (_, hold) => {
        hold("notes-service-new");
        hold(added.id);
        return new Promise<void>((resolve) => (finish = resolve));
      },
    );
    await vi.waitFor(() =>
      expect(
        runContainerAction(nas, "notes-service-new", "start"),
      ).rejects.toMatchObject({ statusCode: 409 }),
    );
    for (const reference of [added.id, added.id.slice(0, 12)]) {
      await expect(
        runContainerAction(nas, reference, "stop"),
      ).rejects.toMatchObject({ statusCode: 409 });
    }
    expect(changes()).toEqual([]);

    finish();
    await rollback;
    await expect(
      runContainerAction(nas, "notes-service-new", "stop"),
    ).resolves.toBe("Container stopped");
  });

  it("lets only one of two that arrive together through", async () => {
    const settled = await Promise.allSettled([
      runContainerAction(nas, "notes-service", "restart"),
      runContainerAction(nas, "notes-service", "restart"),
    ]);
    expect(settled.map(({ status }) => status).sort()).toEqual([
      "fulfilled",
      "rejected",
    ]);
    expect(changes()).toHaveLength(1);
  });

  it("frees the container when its action fails", async () => {
    engine.failures["POST /containers/:ref/stop"] = "status";
    await expect(
      runContainerAction(nas, "notes-service", "stop"),
    ).rejects.toMatchObject({ statusCode: 502 });
    engine.failures = {};
    await expect(
      runContainerAction(nas, "notes-service", "stop"),
    ).resolves.toBe("Container stopped");
  });
});

describe("runContainerAction", () => {
  it("says when there was nothing to do", async () => {
    engine.find("notes-service")!.running = false;
    await expect(
      runContainerAction(nas, "notes-service", "stop"),
    ).resolves.toBe("Container already stopped");
  });

  it("answers 404 for a container that is not there", async () => {
    await expect(runContainerAction(nas, "nope", "stop")).rejects.toMatchObject(
      {
        statusCode: 404,
        message: "NAS has no container called nope.",
      },
    );
  });

  describe("a restart whose answer never came", () => {
    const restart = () => runContainerAction(nas, "notes-service", "restart");

    it("is done when Docker restarted it all the same", async () => {
      engine.failures["POST /containers/:ref/restart"] = "timeout-after";
      await expect(restart()).resolves.toBe("Container restarted");
    });

    it("is finished here when it was cut off after the stop", async () => {
      const notes = engine.find("notes-service")!;
      engine.failures["POST /containers/:ref/restart"] = "timeout";
      engine.before = (call) => {
        if (call.endsWith("/restart")) notes.running = false;
      };
      await expect(restart()).resolves.toBe("Container restarted");
      expect(notes.running).toBe(true);
    });

    it("has failed when the same process still runs", async () => {
      engine.failures["POST /containers/:ref/restart"] = "timeout";
      await expect(restart()).rejects.toMatchObject({
        statusCode: 502,
        message:
          "Docker did not answer in time. The container still runs as it did before, so it was not restarted.",
      });
    });

    it("has failed when the container cannot be started any more", async () => {
      const notes = engine.find("notes-service")!;
      engine.failures["POST /containers/:ref/restart"] = "timeout";
      engine.failures["POST /containers/:ref/start"] = "status";
      engine.before = (call) => {
        if (call.endsWith("/restart")) notes.running = false;
      };
      await expect(restart()).rejects.toMatchObject({
        statusCode: 502,
        message: expect.stringMatching(/has not been seen running since/),
      });
    });
  });
});

// ── ContainerRollback against a fake Docker Engine ──
// The whole replacement and every failure path, without Docker.

import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  engine,
  fakeDevice as device,
  type FakeContainer,
} from "./FakeDockerEngine.ts";

vi.mock("../../../wrappers/DockerClient.ts", async () => {
  const { fakeDockerModule } = await import("./FakeDockerEngine.ts");
  return fakeDockerModule;
});

import { rollbackToPreviousImage } from "../ContainerRollback.ts";
import { getPreviousImage } from "../ImageTags.ts";

const NAME = "notes-service";
const QUICK = { watchMs: 30, pollMs: 5, healthLimitMs: 90 };

const NEW_IMAGE = {
  config: {
    Env: ["PATH=/usr/bin", "NODE_VERSION=26", "FEATURE_FLAG=new"],
    Cmd: ["node", "src/boot.ts"],
    WorkingDir: "/app",
    ExposedPorts: { "4001/tcp": {} },
    Healthcheck: { Test: ["CMD", "check-new"], Interval: 30 },
    Labels: { "git.sha": "new" },
  },
};
const OLD_IMAGE = {
  config: {
    Env: ["PATH=/usr/bin", "NODE_VERSION=24"],
    Cmd: ["node", "src/index.js"],
    WorkingDir: "/srv",
    Healthcheck: { Test: ["CMD", "check-old"], Interval: 30 },
    Labels: { "git.sha": "old" },
  },
};

let original: FakeContainer;

function resetEngine(originalIsRunning = true): void {
  engine.reset();
  engine.images.set("sha-new", structuredClone(NEW_IMAGE));
  engine.images.set("sha-old", structuredClone(OLD_IMAGE));
  engine.tags.set(`${NAME}:latest`, "sha-new");
  engine.tags.set(`${NAME}:previous`, "sha-old");
  original = engine.add({
    name: NAME,
    image: "sha-new",
    running: originalIsRunning,
    config: {
      ...structuredClone(NEW_IMAGE.config),
      Hostname: "000100010001",
      Env: [...NEW_IMAGE.config.Env, "VAULT_SERVICE_URL=http://vault"],
      Labels: {
        "git.sha": "new",
        "com.docker.compose.service": NAME,
        "com.docker.compose.image": "sha-new",
      },
    },
    hostConfig: {
      NetworkMode: "notes_default",
      PortBindings: { "4001/tcp": [{ HostPort: "4001" }] },
      RestartPolicy: { Name: "always" },
    },
    networks: { notes_default: { Aliases: [NAME, "000100010001"] } },
  });
}

const held: string[] = [];
const rollback = (timing = QUICK) =>
  rollbackToPreviousImage(
    device,
    NAME,
    { id: original.id, name: NAME },
    { hold: (reference) => held.push(reference), timing },
  );
const replacement = () => engine.containers.find((one) => one !== original)!;
/** Whether a call is about the replacement, and not about the original. */
const isOfReplacement = (call: string, verb: RegExp) =>
  verb.test(call) && !call.includes(original.id);

/** The original, untouched or put back, and the tags as they were. */
function expectOriginalBack(running = true): void {
  expect(engine.containers).toEqual([original]);
  expect(original).toMatchObject({ name: NAME, running });
  expect(engine.tags.get(`${NAME}:latest`)).toBe("sha-new");
  expect(engine.tags.get(`${NAME}:previous`)).toBe("sha-old");
}

beforeEach(() => {
  held.length = 0;
  resetEngine();
});

describe("a rollback that works", () => {
  it("swaps the tags and replaces the container", async () => {
    await expect(rollback()).resolves.toMatch(/^Rolled back/);

    expect(engine.tags.get(`${NAME}:latest`)).toBe("sha-old");
    // The way forward again
    expect(engine.tags.get(`${NAME}:previous`)).toBe("sha-new");
    expect(engine.containers).toHaveLength(1);
    expect(engine.containers[0]).toMatchObject({
      name: NAME,
      image: "sha-old",
      running: true,
      hostConfig: { RestartPolicy: { Name: "always" } },
    });
    expect(engine.containers[0].id).not.toBe(original.id);
  });

  it("keeps the operator's settings and none of the newer image's", async () => {
    await rollback();
    const { config } = engine.containers[0];
    expect(config.Env).toEqual([
      "VAULT_SERVICE_URL=http://vault",
      "PATH=/usr/bin",
      "NODE_VERSION=24",
    ]);
    expect(config).toMatchObject({
      Image: "notes-service:latest",
      Cmd: ["node", "src/index.js"],
      WorkingDir: "/srv",
      Healthcheck: { Test: ["CMD", "check-old"] },
      // Published by the operator; the older image does not expose it.
      ExposedPorts: { "4001/tcp": {} },
    });
    expect(config.Labels).toEqual({
      "git.sha": "old",
      "com.docker.compose.service": NAME,
      "com.docker.compose.image": "sha-old",
    });
    expect(config.Hostname).toBeUndefined();
    expect(engine.containers[0].networks).toEqual({
      notes_default: { Aliases: [NAME] },
    });
  });

  it("joins every network, though Docker takes one at creation", async () => {
    original.networks.shared = { Aliases: ["notes"] };
    await rollback();
    expect(Object.keys(engine.containers[0].networks).sort()).toEqual([
      "notes_default",
      "shared",
    ]);
  });

  it("lets the original run until the replacement exists", async () => {
    engine.before = (call) => {
      if (call === "POST /containers/create") {
        expect(original.running).toBe(true);
      }
    };
    await rollback();
    expect(engine.calls).toContain("POST /containers/create");
  });

  it("does not start a container that was stopped", async () => {
    resetEngine(false);
    await expect(rollback()).resolves.toMatch(/stays stopped/);
    expect(engine.containers).toHaveLength(1);
    expect(engine.containers[0]).toMatchObject({
      name: NAME,
      image: "sha-old",
      running: false,
    });
    expect(engine.calls.some((call) => call.endsWith("/start"))).toBe(false);
  });

  it("keeps the volume that had no name of its own", async () => {
    original.hostConfig.Mounts = [{ Type: "volume", Target: "/data" }];
    original.mounts = [
      { Type: "volume", Name: "f00d", Destination: "/data", RW: true },
    ];
    await rollback();
    expect(engine.containers[0].hostConfig).toMatchObject({
      Binds: [],
      Mounts: [{ Type: "volume", Target: "/data", Source: "f00d" }],
    });
  });

  it("changes nothing when a deploy moves the tag meanwhile", async () => {
    engine.images.set("sha-deploy", structuredClone(NEW_IMAGE));
    engine.before = (call) => {
      if (call === "POST /containers/create") {
        engine.tags.set(`${NAME}:latest`, "sha-deploy");
      }
    };
    await expect(rollback()).rejects.toThrow(
      /A deploy moved notes-service:latest during the rollback\. The container was not touched\./,
    );
    expect(engine.containers).toEqual([original]);
    expect(original).toMatchObject({ name: NAME, running: true });
    expect(engine.tags.get(`${NAME}:latest`)).toBe("sha-deploy");
  });

  it("keeps the original until the replacement has passed its health check", async () => {
    let looks = 0;
    engine.images.get("sha-old")!.onStart = (container) => {
      container.health = "starting";
    };
    engine.before = (call) => {
      const added = replacement();
      if (!added?.running || call !== `GET /containers/${added.id}/json`) {
        return;
      }
      expect(engine.containers).toContain(original);
      // Later than a container without a check is watched for
      if (++looks === 10) added.health = "healthy";
    };
    // The looks decide when it is over, so a slow machine gets its time.
    const patient = { ...QUICK, healthLimitMs: 60_000 };
    await expect(rollback(patient)).resolves.toMatch(/^Rolled back/);
    expect(looks).toBe(10);
    expect(engine.containers).toHaveLength(1);
  });

  it("holds its temporary names, and the replacement's id once there is one", async () => {
    engine.before = (call) => {
      if (call === "POST /containers/create") {
        expect(held).toEqual([
          expect.stringMatching(/^notes-service-rollback-new-/),
          expect.stringMatching(/^notes-service-rollback-old-/),
        ]);
      }
      if (call.endsWith("/stop")) expect(held).toContain(replacement().id);
    };
    await rollback();
    expect(held).toHaveLength(3);
  });

  it("says so when the replaced container could not be removed", async () => {
    engine.failures[`DELETE /containers/${original.id}`] = "status";
    await expect(rollback()).resolves.toMatch(
      /delete notes-service-rollback-old-/,
    );
  });
});

describe("a rollback that is refused", () => {
  const expectRefusal = async (reason: RegExp) => {
    await expect(rollback()).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringMatching(reason),
    });
    expect(original).toMatchObject({ name: NAME, running: true });
    expect(engine.calls.every((call) => call.startsWith("GET"))).toBe(true);
  };

  it("needs a :previous image", async () => {
    engine.tags.delete(`${NAME}:previous`);
    await expectRefusal(/No previous image/);
  });

  it("does nothing where the previous image already runs", async () => {
    engine.tags.set(`${NAME}:previous`, "sha-new");
    await expectRefusal(/already runs the previous image/);
  });

  it("does not stop a container that Docker removes when it stops", async () => {
    original.hostConfig.AutoRemove = true;
    await expectRefusal(/could not be put back/);
  });
});

describe("a rollback that fails", () => {
  it.each([
    [
      "exits at once",
      (container: FakeContainer) => {
        container.running = false;
        container.exitCode = 1;
      },
      /did not keep running \(exit code 1\)/,
    ],
    [
      "is restarted by Docker over and over",
      (container: FakeContainer) => {
        container.restartCount = 1;
      },
      /did not keep running/,
    ],
    [
      "turns unhealthy",
      (container: FakeContainer) => {
        container.health = "unhealthy";
      },
      /is unhealthy/,
    ],
    [
      "never passes its health check",
      (container: FakeContainer) => {
        container.health = "starting";
      },
      /did not pass its health check within/,
    ],
  ])(
    "restores the original when the replacement %s",
    async (_, onStart, reason) => {
      engine.images.get("sha-old")!.onStart = onStart;
      const failure = rollback();
      await expect(failure).rejects.toMatchObject({
        statusCode: 502,
        message: expect.stringMatching(reason),
      });
      await expect(failure).rejects.toThrow(/original is back and running/);
      expectOriginalBack();
    },
  );

  it.each([
    ["the replacement cannot be created", "POST /containers/create"],
    ["the stop fails", "POST /containers/:ref/stop"],
    ["a rename fails", "POST /containers/:ref/rename"],
    ["the tag cannot be moved", "POST /images/:ref/tag"],
  ])("leaves the original running when %s", async (_, route) => {
    engine.failures[route] = "status";
    await expect(rollback()).rejects.toMatchObject({ statusCode: 502 });
    expectOriginalBack();
  });

  it("moves a replacement aside that Docker removes only at the second try", async () => {
    engine.images.get("sha-old")!.onStart = (container) => {
      container.running = false;
    };
    let refused = false;
    engine.before = (call) => {
      engine.failures = {};
      if (!refused && isOfReplacement(call, /^DELETE .containers/)) {
        refused = true;
        engine.failures[call] = "status";
      }
    };
    await expect(rollback()).rejects.toThrow(/back and running\.$/);
    expect(refused).toBe(true);
    expectOriginalBack();
  });

  it("restores the original beside a replacement that cannot be removed", async () => {
    engine.images.get("sha-old")!.onStart = (container) => {
      container.running = false;
    };
    engine.before = (call) => {
      if (isOfReplacement(call, /^DELETE .containers/)) {
        engine.failures[call] = "status";
      }
    };
    await expect(rollback()).rejects.toThrow(
      /back and running\. The failed replacement could not be removed: delete notes-service-rollback-new-/,
    );
    expect(original).toMatchObject({ name: NAME, running: true });
    expect(replacement()).toMatchObject({
      name: expect.stringMatching(/^notes-service-rollback-new-/),
      running: false,
    });
  });

  it("does not start the original beside a replacement that still runs", async () => {
    engine.images.get("sha-old")!.onStart = (container) => {
      container.health = "unhealthy";
    };
    engine.before = (call) => {
      if (isOfReplacement(call, /^DELETE .containers|\/stop$/)) {
        engine.failures[call] = "status";
      }
    };
    await expect(rollback()).rejects.toThrow(
      /still runs and could not be stopped, so the original was not started again\. Remove notes-service-rollback-new-\w+, then start notes-service\./,
    );
    expect(original).toMatchObject({ name: NAME, running: false });
  });

  describe("and cannot remove or stop a replacement that runs", () => {
    /** Docker's answers to a look at the replacement once it refused to go. */
    const looksAfterwards = (answer: () => void) => {
      engine.images.get("sha-old")!.onStart = (container) => {
        container.health = "unhealthy";
      };
      let refused = false;
      engine.before = (call) => {
        if (isOfReplacement(call, /^DELETE .containers|\/stop$/)) {
          engine.failures[call] = "status";
          refused = true;
        } else if (
          refused &&
          call === `GET /containers/${replacement().id}/json`
        ) {
          delete engine.failures[call];
          answer();
        }
      };
    };
    const missLook = () => {
      const call = `GET /containers/${replacement().id}/json`;
      engine.failures[call] = "timeout";
    };

    it("does not start the original while nobody can tell whether it runs", async () => {
      looksAfterwards(missLook);
      await expect(rollback()).rejects.toThrow(
        /Docker does not tell whether the failed replacement still runs, so the original was not started again\. Remove notes-service-rollback-new-\w+, then start notes-service\./,
      );
      expect(original).toMatchObject({ name: NAME, running: false, starts: 1 });
      expect(replacement().running).toBe(true);
    });

    it("goes by the ids when nobody can tell the names either", async () => {
      looksAfterwards(() => {});
      const { before } = engine;
      engine.before = (call) => {
        void before(call);
        const refused = Object.keys(engine.failures).length > 0;
        if (!refused) return;
        engine.failures["POST /containers/:ref/rename"] = "status";
        engine.failures["GET /containers/:ref/json"] = "timeout";
      };
      const message = await rollback().catch((error: Error) => error.message);
      const idOf = ({ id }: FakeContainer) => id.slice(0, 12);
      expect(message).toContain(
        `so the original was not started again. Remove ${idOf(replacement())}, then start ${idOf(original)}.`,
      );
      // The names that a guess would have mixed up
      expect(replacement().name).toBe(NAME);
      expect(original.name).toMatch(/^notes-service-rollback-old-/);
    });

    it("looks again, and starts the original once it is seen stopped", async () => {
      let looks = 0;
      looksAfterwards(() => {
        // Every first and second look goes missing.
        if (++looks % 3 !== 0) missLook();
        else replacement().running = false;
      });
      await expect(rollback()).rejects.toThrow(
        /back and running\. The failed replacement could not be removed/,
      );
      expect(original).toMatchObject({ name: NAME, running: true, starts: 2 });
    });
  });

  it("takes a removal whose answer was lost for what it was", async () => {
    engine.images.get("sha-old")!.onStart = (container) => {
      container.running = false;
    };
    engine.before = (call) => {
      if (isOfReplacement(call, /^DELETE .containers/)) {
        engine.failures[call] = "timeout-after";
      }
    };
    await expect(rollback()).rejects.toThrow(/back and running\.$/);
    expectOriginalBack();
  });

  it("does not start the original while nobody can tell what has its name", async () => {
    engine.images.get("sha-old")!.onStart = (container) => {
      container.running = false;
    };
    engine.before = (call) => {
      if (isOfReplacement(call, /^DELETE .containers/)) {
        engine.failures[`POST /containers/${original.id}/rename`] = "status";
        engine.failures[`GET /containers/${NAME}/json`] = "timeout";
      }
    };
    await expect(rollback()).rejects.toThrow(
      /Docker does not tell what is called notes-service now, so the original was not started again\. Find that out, then start notes-service-rollback-old-\w+\./,
    );
    expect(original.running).toBe(false);
  });

  it("tells of the replacement it could not remove, whoever has the name", async () => {
    engine.images.get("sha-old")!.onStart = (container) => {
      container.running = false;
    };
    engine.before = (call) => {
      if (isOfReplacement(call, /^DELETE .containers/)) {
        engine.failures[call] = "status";
        engine.failures[`POST /containers/${original.id}/rename`] = "status";
        engine.failures[`GET /containers/${NAME}/json`] = "timeout";
      }
    };
    await expect(rollback()).rejects.toThrow(
      /Find that out, then start notes-service-rollback-old-\w+\. The failed replacement could not be removed: delete notes-service-rollback-new-\w+, or Docker may start it again\./,
    );
    expect(original.running).toBe(false);
  });

  it("starts the original again after a stop whose answer was lost", async () => {
    engine.failures["POST /containers/:ref/stop"] = "timeout-after";
    await expect(rollback()).rejects.toThrow(/back and running/);
    expectOriginalBack();
  });

  it("gives the name back after a rename whose answer was lost", async () => {
    engine.failures[`POST /containers/${original.id}/rename`] = "timeout-after";
    await expect(rollback()).rejects.toMatchObject({ statusCode: 502 });
    expectOriginalBack();
  });

  it("leaves a stopped original stopped", async () => {
    resetEngine(false);
    engine.before = (call) => {
      // Only the replacement's rename fails
      if (/rename$/.test(call) && !call.includes(original.id)) {
        engine.failures[call] = "status";
      }
    };
    await expect(rollback()).rejects.toThrow(/stopped as it was/);
    expectOriginalBack(false);
    expect(engine.calls.some((call) => call.endsWith("/start"))).toBe(false);
  });

  it("says plainly when the original does not come back", async () => {
    engine.images.get("sha-old")!.onStart = (container) => {
      container.running = false;
    };
    engine.failures[`POST /containers/${original.id}/start`] = "status";
    await expect(rollback()).rejects.toThrow(
      /has NOT been seen running since\. Look at notes-service, and start it by hand\./,
    );
  });
});

describe("the tags after a rollback that failed", () => {
  beforeEach(() => {
    engine.failures["POST /containers/create"] = "status";
  });

  it("have no :latest where there was none", async () => {
    engine.tags.delete(`${NAME}:latest`);
    await expect(rollback()).rejects.toThrow(/was not touched\.$/);
    expect([...engine.tags]).toEqual([[`${NAME}:previous`, "sha-old"]]);
    expect(engine.images.has("sha-old")).toBe(true);
  });

  it("stay where a deploy has put them meanwhile", async () => {
    engine.tags.delete(`${NAME}:latest`);
    engine.images.set("sha-deploy", structuredClone(NEW_IMAGE));
    engine.before = (call) => {
      if (call === "POST /containers/create") {
        engine.tags.set(`${NAME}:latest`, "sha-deploy");
      }
    };
    await expect(rollback()).rejects.toMatchObject({ statusCode: 502 });
    expect(engine.tags.get(`${NAME}:latest`)).toBe("sha-deploy");
    expect(engine.tags.get(`${NAME}:previous`)).toBe("sha-old");
  });

  it("are named when they could not be put back", async () => {
    engine.before = (call) => {
      if (call === "POST /containers/create") {
        engine.failures["POST /images/:ref/tag"] = "status";
      }
    };
    await expect(rollback()).rejects.toThrow(
      /The image tag notes-service:previous and notes-service:latest could not be put back: check it before the next deploy\.$/,
    );
  });
});

describe("containers a rollback did not make", () => {
  it("removes its own container after a create whose answer was lost", async () => {
    engine.failures["POST /containers/create"] = "timeout-after";
    await expect(rollback()).rejects.toThrow(/was not touched/);
    expectOriginalBack();
  });

  it("deletes nothing when a create times out and made nothing", async () => {
    engine.failures["POST /containers/create"] = "timeout";
    const foreign = engine.add({ name: "somebody-elses", image: "sha-new" });
    await expect(rollback()).rejects.toMatchObject({ statusCode: 502 });
    expect(engine.containers).toEqual([original, foreign]);
    expect(engine.calls.some((call) => call.startsWith("DELETE"))).toBe(false);
  });

  it("leaves alone a container that took the name in the middle of it", async () => {
    // A deploy starts its own notes-service while the name is free.
    let foreign: FakeContainer | null = null;
    engine.before = (call) => {
      if (/rename$/.test(call) && !call.includes(original.id) && !foreign) {
        foreign = engine.add({ name: NAME, image: "sha-new" });
      }
    };
    await expect(rollback()).rejects.toThrow(
      /Another container has taken the name notes-service/,
    );
    expect(engine.containers).toContain(foreign);
    expect(foreign).toMatchObject({ name: NAME, running: true });
    // Two of one service would fight over its port.
    expect(original.running).toBe(false);
    expect(original.name).toMatch(/^notes-service-rollback-old-/);
  });
});

describe("getPreviousImage", () => {
  it("describes the :previous image, or null without one", async () => {
    expect(await getPreviousImage(device, NAME)).toMatchObject({
      tag: `${NAME}:previous`,
      gitSha: "old",
      size: 10,
    });
    engine.tags.delete(`${NAME}:previous`);
    expect(await getPreviousImage(device, NAME)).toBeNull();
  });
});

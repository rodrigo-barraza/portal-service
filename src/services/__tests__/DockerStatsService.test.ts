// ── DockerStatsService against a fake Docker ──
// Each test loads the service anew: its readings, back-off and demand live
// in the module.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hosts = await vi.hoisted(
  () => import("../docker/__tests__/FakeDockerHosts.ts"),
);
const {
  AWAY,
  NAS,
  countCalls,
  docker,
  dockerWith,
  except,
  hangs,
  idOf,
  isDone,
  listed,
  refuses,
  settle,
  stats,
} = hosts;
const persistSnapshot = vi.hoisted(() => vi.fn(async () => {}));

vi.mock("../../config.ts", () => hosts.config);
vi.mock("../../wrappers/DockerClient.ts", () => hosts.dockerClientModule);
vi.mock("../ContainerMetricsService.ts", () => ({
  PERSIST_INTERVAL_MS: 30_000,
  default: { persistSnapshot },
}));

let service: typeof import("../DockerStatsService.ts").default;
// The error classes the freshly loaded service knows
let errors: typeof import("../../wrappers/DockerErrors.ts");

const tick = async () => {
  service._tick();
  await settle();
};

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 11, 23, 21) });
  vi.resetModules();
  hosts.reset();
  persistSnapshot.mockClear();
  ({ default: service } = await import("../DockerStatsService.ts"));
  errors = await import("../../wrappers/DockerErrors.ts");
});
afterEach(() => void vi.useRealTimers());

const pass = (seconds: number) => vi.setSystemTime(Date.now() + seconds * 1000);
const byName = async (name: string) =>
  (await service.getAll(NAS)).find((container) => container.name === name)!;

describe("the containers", () => {
  it("keeps one whose stats call failed, with its state and the reason", async () => {
    docker.answers[NAS] = dockerWith(
      [listed("notes"), listed("slow"), listed("old", "exited", "Exited (0)")],
      (name) => {
        if (name === "slow") throw new errors.DockerTimeoutError(8000);
        return stats();
      },
    );
    await tick();

    expect((await service.getAll(NAS)).map(({ name }) => name)).toEqual([
      "notes",
      "old",
      "slow",
    ]);
    expect(await byName("slow")).toMatchObject({
      state: "running",
      statsAvailable: false,
      statsError: "Docker did not answer in time.",
      memory: { used: 0 },
    });
    expect(await byName("old")).toMatchObject({
      state: "exited",
      statsAvailable: false,
      statsError: null,
    });
    expect(await byName("notes")).toMatchObject({
      statsAvailable: true,
      statsError: null,
      memory: { used: 999, limit: 5000, limited: true },
      lifecycle: { restartPolicy: "always", exitCode: null },
    });
  });

  it("marks its own container, and only it", async () => {
    docker.answers[NAS] = dockerWith([
      listed("notes"),
      listed("portal-service"),
    ]);
    docker.answers[AWAY] = dockerWith([listed("portal-service")]);
    await tick();
    const all = await service.getAll();
    expect(
      all.map((container) => [
        container.device,
        container.name,
        container.protected,
      ]),
    ).toEqual([
      [NAS, "notes", false],
      [NAS, "portal-service", true],
      [AWAY, "portal-service", false],
    ]);
  });

  it("never has more than 32 calls out to one Docker", async () => {
    const names = Array.from({ length: 80 }, (_, index) => `app-${index}`);
    docker.answers[NAS] = dockerWith(names.map((name) => listed(name)));
    await tick();
    expect(countCalls("/stats?")).toBe(80);
    expect(docker.mostAtOnce).toBe(32);
  });

  it("measures the processor from the first look on, with one sample after it", async () => {
    docker.answers[NAS] = dockerWith([listed("notes")]);
    service.noteDemand();
    await tick();
    expect((await byName("notes")).cpu).toEqual({ percent: 50, cores: 8 });
    expect(countCalls("one-shot=true")).toBe(0);

    pass(5);
    await tick();
    expect((await byName("notes")).cpu).toEqual({ percent: 50, cores: 8 });
    expect(countCalls("one-shot=true")).toBe(1);
    expect(countCalls("/stats?")).toBe(2);
  });

  it("reads a container that was made again as a new one", async () => {
    docker.answers[NAS] = dockerWith([listed("notes")]);
    service.noteDemand();
    await tick();
    docker.answers[NAS] = dockerWith([
      { ...listed("remade"), Names: ["/notes"] },
    ]);
    docker.calls = [];
    pass(5);
    await tick();
    expect(docker.calls.filter((call) => call.includes("/stats?"))).toEqual([
      `${NAS} /containers/${idOf("remade")}/stats?stream=false`,
    ]);
    expect((await byName("notes")).cpu.percent).toBe(50);
  });

  it("stops asking a Docker that has stopped answering", async () => {
    const names = Array.from({ length: 120 }, (_, index) => `app-${index}`);
    const listing = dockerWith(names.map((name) => listed(name)));
    docker.answers[NAS] = (path) => {
      if (/stats|\/json$/.test(path)) throw new errors.DockerTimeoutError(8000);
      return listing(path);
    };
    await tick();
    // The 32 that were out, and the few let out before the eighth gave up
    expect(countCalls("/stats?")).toBeLessThanOrEqual(40);
    const all = await service.getAll(NAS);
    expect(all).toHaveLength(120);
    expect(all.every(({ statsError }) => statsError !== null)).toBe(true);
  });

  it("gives rates from the second sample on", async () => {
    let received = 1000;
    docker.answers[NAS] = dockerWith([listed("notes")], () => stats(received));
    service.noteDemand();
    await tick();
    expect((await byName("notes")).network.rxRate).toBeNull();

    received = 6000;
    pass(10);
    await tick();
    expect((await byName("notes")).network.rxRate).toBe(500);
  });

  it("shows a stopped container at once after an action", async () => {
    docker.answers[NAS] = dockerWith([listed("notes")]);
    await tick();
    expect((await byName("notes")).state).toBe("running");

    docker.answers[NAS] = dockerWith([
      listed("notes", "exited", "Exited (0) 1 second ago"),
    ]);
    expect((await byName("notes")).state).toBe("running");
    await service.renewLists(NAS);
    expect(await byName("notes")).toMatchObject({
      state: "exited",
      statsAvailable: false,
      memory: { used: 0 },
    });
  });

  it("inspects a steady container once, and a changed one again", async () => {
    docker.answers[NAS] = dockerWith([listed("notes")]);
    service.noteDemand();
    await tick();
    pass(10);
    await tick();
    expect(countCalls(`${idOf("notes")}/json`)).toBe(1);

    docker.answers[NAS] = dockerWith([
      listed("notes", "running", "Up 2 days (unhealthy)"),
    ]);
    pass(10);
    await tick();
    expect(countCalls(`${idOf("notes")}/json`)).toBe(2);
  });
});

describe("a device that does not answer", () => {
  it("is named, with a plain reason, beside those that do", async () => {
    docker.answers[NAS] = dockerWith([listed("notes")]);
    await tick();
    await expect(service.getAll()).resolves.toHaveLength(1);
    expect(service.getDeviceReadings()).toEqual([
      {
        deviceId: NAS,
        name: "Synology NAS",
        reachable: true,
        error: null,
        sampledAt: "2026-12-23T21:00:00.000Z",
        stale: false,
      },
      {
        deviceId: AWAY,
        name: "Workstation 2",
        reachable: false,
        error: "Docker refused the connection.",
        sampledAt: null,
        stale: false,
      },
    ]);
    expect(service.getDeviceReadings(NAS)).toHaveLength(1);
  });

  it("keeps its last reading, marked stale", async () => {
    docker.answers[NAS] = dockerWith([listed("notes")]);
    await tick();
    docker.answers[NAS] = refuses;
    pass(60);
    await service.getAll(NAS);
    await settle();
    await expect(service.getAll(NAS)).resolves.toHaveLength(1);
    expect(service.getDeviceReadings(NAS)[0]).toMatchObject({
      reachable: false,
      stale: true,
      sampledAt: "2026-12-23T21:00:00.000Z",
    });
  });

  it("is asked again after 30 s, then less and less often", async () => {
    service.noteDemand();
    const lists = () => countCalls(`${AWAY} /containers/json`);
    await tick();
    expect(lists()).toBe(1);
    pass(20);
    await tick();
    expect(lists()).toBe(1);
    pass(12);
    await tick();
    expect(lists()).toBe(2);
    pass(40);
    await tick();
    expect(lists()).toBe(2);
    pass(22);
    await tick();
    expect(lists()).toBe(3);

    // Never less often than every five minutes
    for (let round = 0; round < 5; round++) {
      pass(300);
      await tick();
    }
    expect(lists()).toBe(8);
  });
});

describe("the collector", () => {
  it("samples every 5 s while somebody looks, else every 30 s", async () => {
    docker.answers[NAS] = dockerWith([listed("notes")]);
    const rounds = () => countCalls("/stats?");
    await tick();
    for (let step = 0; step < 6; step++) {
      pass(5);
      await tick();
    }
    expect(rounds()).toBe(2);

    service.noteDemand();
    for (let step = 0; step < 4; step++) {
      pass(5);
      await tick();
    }
    expect(rounds()).toBe(6);

    pass(121);
    await tick();
    pass(5);
    await tick();
    expect(rounds()).toBe(7);
  });

  it("keeps no history of a container it has no figures of", async () => {
    docker.answers[NAS] = dockerWith(
      [listed("notes"), listed("slow"), listed("old", "exited", "Exited (0)")],
      (name) => {
        if (name === "slow") throw new errors.DockerStatusError(500, "");
        return stats();
      },
    );
    const kept = () =>
      service
        .getHistory(NAS)
        [NAS].map(({ containers }) => Object.keys(containers));
    await tick();
    expect(kept()).toEqual([["notes"]]);
    expect(persistSnapshot).toHaveBeenLastCalledWith(NAS, [
      expect.objectContaining({ name: "notes" }),
    ]);
  });

  it("goes on measuring a container that is paused", async () => {
    service.noteDemand();
    for (const entry of [
      listed("notes"),
      listed("notes", "paused", "Up 2 days (Paused)"),
      listed("notes"),
    ]) {
      docker.answers[NAS] = dockerWith([entry]);
      await tick();
      expect(await byName("notes")).toMatchObject({
        state: entry.State,
        statsAvailable: true,
        memory: { used: 999 },
      });
      pass(5);
    }
    expect(
      service
        .getHistory(NAS)
        [NAS].map(({ containers }) => containers.notes.memoryUsed),
    ).toEqual([999, 999, 999]);
  });
});

describe("the machines", () => {
  /** The kernel's files take their own time. */
  const ownFigures = () =>
    vi.waitFor(() => expect(service.getHosts()[0].reachable).toBe(true));

  it("reads its own from the kernel and another's from Docker", async () => {
    docker.answers[AWAY] = dockerWith([]);
    await tick();
    await ownFigures();
    const [nas, workstation, ...others] = service.getHosts();
    expect(others).toEqual([]);
    expect(nas).toMatchObject({
      deviceId: NAS,
      name: "Synology NAS",
      scope: "host",
      reachable: true,
      error: null,
    });
    expect(nas.memory?.used).toBeGreaterThan(0);
    expect(workstation).toEqual({
      deviceId: AWAY,
      name: "Workstation 2",
      scope: "docker",
      reachable: true,
      error: null,
      cores: 8,
      cpuPercent: null,
      load: null,
      uptimeSeconds: null,
      memory: { total: 8000, used: null, available: null, percent: null },
      swap: null,
      volume: null,
      sampledAt: "2026-12-23T21:00:00.000Z",
    });
    expect(countCalls("/system/df")).toBe(0);
  });

  it("says so of one that was never read", async () => {
    docker.answers[AWAY] = hangs;
    expect(service.getHosts()).toMatchObject([
      { reachable: false, error: "This machine has not been read yet." },
      { reachable: false, error: "Docker has not been read yet." },
    ]);
    await expect(service.getDeviceSpecs()).resolves.toEqual({});
  });

  it("gives the reason as soon as one refuses, before there is a list", async () => {
    docker.answers[AWAY] = except("/containers/json", hangs, refuses);
    service.getHosts();
    await tick();
    expect(service.getDeviceReadings(AWAY)[0].error).toBe(
      "Docker has not been read yet.",
    );
    expect(service.getHosts()[1]).toMatchObject({
      reachable: false,
      error: "Docker refused the connection.",
    });
  });

  it("gives no figures of a machine that has gone away since", async () => {
    docker.answers[AWAY] = dockerWith([]);
    await tick();
    expect(service.getHosts()[1].reachable).toBe(true);
    docker.answers[AWAY] = refuses;
    pass(40);
    await tick();
    expect(service.getHosts()[1]).toMatchObject({
      reachable: false,
      error: "Docker refused the connection.",
      cores: null,
      memory: null,
    });
  });
});

describe("a request while a Docker is slow", () => {
  const slowList = (rest = dockerWith([listed("notes")])) =>
    except("/containers/json", hangs, rest);

  it("gets the last list at once, with its age", async () => {
    docker.answers[NAS] = dockerWith([listed("notes")]);
    await tick();
    docker.answers[NAS] = slowList();
    pass(100);
    const request = service.getAll();
    expect(await isDone(request)).toBe(true);
    expect(await request).toHaveLength(1);
    expect(countCalls(`${NAS} /containers/json`)).toBe(2);
    expect(service.getDeviceReadings(NAS)[0]).toMatchObject({
      reachable: true,
      sampledAt: "2026-12-23T21:00:00.000Z",
      stale: true,
    });
  });

  it("is told at once of a device that was never read", async () => {
    docker.answers[NAS] = slowList();
    const request = service.getAll();
    expect(await isDone(request)).toBe(true);
    expect(await request).toEqual([]);
    // Asked all the same, for the next one
    expect(countCalls(`${NAS} /containers/json`)).toBe(1);
    expect(service.getDeviceReadings(NAS)[0]).toEqual({
      deviceId: NAS,
      name: "Synology NAS",
      reachable: false,
      error: "Docker has not been read yet.",
      sampledAt: null,
      stale: false,
    });
  });

  it("gets the machines as last read", async () => {
    docker.answers[AWAY] = dockerWith([]);
    await tick();
    docker.answers[AWAY] = hangs;
    pass(600);
    expect(service.getHosts()[1]).toMatchObject({
      reachable: true,
      cores: 8,
      sampledAt: "2026-12-23T21:00:00.000Z",
    });
    expect(await isDone(service.getDeviceSpecs())).toBe(true);
    expect(countCalls(`${AWAY} /info`)).toBe(2);
  });

  it("does not take a list from before the action for a new one", async () => {
    let answer = (_: unknown) => {};
    const before = new Promise((resolve) => (answer = resolve));
    docker.answers[NAS] = except(
      "/containers/json",
      () => before,
      dockerWith([listed("notes")]),
    );
    await service.getAll(NAS);
    await settle();
    const renewed = service.renewLists(NAS);
    docker.answers[NAS] = dockerWith([listed("notes", "exited")]);
    answer([listed("notes")]);
    await renewed;
    expect((await byName("notes")).state).toBe("exited");
  });

  it("gets a list taken now where it asks for the newest", async () => {
    docker.answers[NAS] = dockerWith([]);
    await tick();
    docker.answers[NAS] = dockerWith([listed("young")]);
    await expect(service.getAll(NAS)).resolves.toEqual([]);
    await expect(service.getAll(NAS, { newest: true })).resolves.toHaveLength(
      1,
    );
  });

  it("waits for a first list where it asks to, and for no other", async () => {
    vi.useFakeTimers({
      toFake: ["Date", "setTimeout", "clearTimeout"],
      now: Date.UTC(2026, 11, 23, 21),
    });
    docker.answers[NAS] = slowList();
    const unread = service.getAll(undefined, { first: true });
    expect(await isDone(unread)).toBe(false);
    await vi.advanceTimersByTimeAsync(1500);
    expect(await isDone(unread)).toBe(true);
    await expect(unread).resolves.toEqual([]);

    docker.answers[AWAY] = dockerWith([listed("notes")]);
    pass(40);
    await service.getAll(AWAY, { first: true });
    docker.answers[AWAY] = slowList();
    pass(40);
    const known = service.getAll(AWAY, { first: true });
    expect(await isDone(known)).toBe(true);
    await expect(known).resolves.toHaveLength(1);
  });

  it("waits a moment, and no longer, when it has changed something", async () => {
    vi.useFakeTimers({
      toFake: ["Date", "setTimeout", "clearTimeout"],
      now: Date.UTC(2026, 11, 23, 21),
    });
    docker.answers[NAS] = dockerWith([listed("notes")]);
    await tick();
    docker.answers[NAS] = slowList();
    const renewed = service.renewLists(NAS);
    // Another page meanwhile
    const request = service.getAll(NAS);
    expect(await isDone(request)).toBe(true);
    expect(await request).toHaveLength(1);
    expect(service.getDeviceReadings(NAS)[0].stale).toBe(true);
    expect(await isDone(renewed)).toBe(false);
    await vi.advanceTimersByTimeAsync(1500);
    expect(await isDone(renewed)).toBe(true);
  });
});

describe("a device that is given another Docker", () => {
  const seen = async () => (await service.getAll(AWAY)).map(({ name }) => name);

  it("starts from nothing, and is asked at once", async () => {
    docker.answers[AWAY] = dockerWith([listed("old-app")]);
    await tick();
    docker.answers[AWAY] = refuses;
    pass(40);
    await tick();
    expect(service.getHistory(AWAY)[AWAY]).toHaveLength(1);
    expect(service.getDeviceReadings(AWAY)[0].reachable).toBe(false);

    hosts.moveWorkstation();
    docker.answers.replacement = dockerWith([]);
    expect(service.getDeviceReadings(AWAY)[0]).toMatchObject({
      sampledAt: null,
      error: "Docker has not been read yet.",
    });
    expect(service.getHistory(AWAY)).toEqual({ [AWAY]: [] });
    // The old one's back-off is not the new one's
    await tick();
    expect(service.getDeviceReadings(AWAY)[0].reachable).toBe(true);
    await expect(seen()).resolves.toEqual([]);
  });

  it("takes no late answer of the old one", async () => {
    let answer = (_: unknown) => {};
    const late = new Promise((resolve) => (answer = resolve));
    docker.answers[AWAY] = except(
      "/containers/json",
      () => late,
      dockerWith([listed("old-app")]),
    );
    await tick();
    hosts.moveWorkstation();
    docker.answers.replacement = dockerWith([listed("new-app")]);
    await tick();
    answer([listed("old-app")]);
    await settle();
    await expect(seen()).resolves.toEqual(["new-app"]);
    expect(
      service
        .getHistory(AWAY)
        [AWAY].flatMap(({ containers }) => Object.keys(containers)),
    ).toEqual(["new-app"]);
    expect(persistSnapshot).not.toHaveBeenCalledWith(AWAY, [
      expect.objectContaining({ name: "old-app" }),
    ]);
  });
});

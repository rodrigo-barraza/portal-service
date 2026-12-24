// ── DockerStatsService against a fake Docker ──
// Each test loads the service anew: its readings, back-off and demand live
// in the module.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const NAS = "synology";
const AWAY = "workstation2";

type Answer = (path: string) => unknown;

const docker = vi.hoisted(() => ({
  answers: {} as Record<string, (path: string) => unknown>,
  calls: [] as string[],
  running: { synology: 0, workstation2: 0 },
  mostAtOnce: 0,
}));
const persistSnapshot = vi.hoisted(() => vi.fn(async () => {}));

vi.mock("../../config.ts", () => ({
  DEVICES: {
    synology: { name: "Synology NAS", dockerApi: "unix:///docker.sock" },
    workstation2: { name: "Workstation 2", dockerApi: "tcp://192.0.2.1:2375" },
    raspi: { name: "Raspberry Pi", dockerApi: null },
  },
  PROJECTS: { "portal-service": { dockerProject: "portal-service" } },
}));
vi.mock("../ContainerMetricsService.ts", () => ({
  PERSIST_INTERVAL_MS: 30_000,
  default: { persistSnapshot },
}));
vi.mock("../../wrappers/DockerClient.ts", () => {
  const dockerGetJson = async (
    device: { dockerApi: string },
    path: string,
  ): Promise<unknown> => {
    const id = device.dockerApi.startsWith("unix")
      ? "synology"
      : "workstation2";
    docker.calls.push(`${id} ${path}`);
    docker.running[id]++;
    docker.mostAtOnce = Math.max(docker.mostAtOnce, docker.running[id]);
    try {
      for (let turn = 0; turn < 3; turn++) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      return await docker.answers[id](path);
    } finally {
      docker.running[id]--;
    }
  };
  return {
    DockerClient: {
      dockerGetJson,
      dockerGet: async (device: { dockerApi: string }, path: string) =>
        JSON.stringify(await dockerGetJson(device, path)),
    },
  };
});

let service: typeof import("../DockerStatsService.ts").default;
// The error classes the freshly loaded service knows
let errors: typeof import("../../wrappers/DockerErrors.ts");

const idOf = (name: string) =>
  Buffer.from(name).toString("hex").padEnd(64, "0").slice(0, 64);
const listed = (name: string, State = "running", Status = "Up 2 days") => ({
  Id: idOf(name),
  Names: [`/${name}`],
  Image: `${name}:latest`,
  State,
  Status,
});
/** The counters of a container that keeps half of one core busy, of eight. */
const processor = (at: number) => {
  const sinceBoot = at - Date.UTC(2026, 11, 1);
  return {
    cpu_usage: { total_usage: sinceBoot * 0.5e6 },
    system_cpu_usage: sinceBoot * 8e6,
    online_cpus: 8,
  };
};
const stats = (received = 1000) => ({
  read: new Date().toISOString(),
  cpu_stats: processor(Date.now()),
  memory_stats: { usage: 1000, limit: 5000, stats: { total_inactive_file: 1 } },
  networks: { eth0: { rx_bytes: received, tx_bytes: 0 } },
});
const inspect = {
  State: { Running: true, StartedAt: "2026-12-21T16:20:01Z" },
  HostConfig: { RestartPolicy: { Name: "always" } },
};

/** A Docker with these containers; `statsOf` answers a stats call. */
function dockerWith(
  containers: ReturnType<typeof listed>[],
  statsOf: (name: string) => unknown = () => stats(),
): Answer {
  return (path) => {
    if (path === "/info") return { NCPU: 8, MemTotal: 8000, OSType: "linux" };
    if (path.startsWith("/containers/json")) return containers;
    const id = path.split("/")[2];
    const entry = containers.find(({ Id }) => Id === id)!;
    if (!path.includes("/stats?")) return { Id: id, ...inspect };
    const answer = statsOf(entry.Names[0].slice(1)) as object;
    if (path.includes("one-shot=true")) return answer;
    const earlier = Date.now() - 1000;
    return {
      ...answer,
      preread: new Date(earlier).toISOString(),
      precpu_stats: processor(earlier),
    };
  };
}
const refuses: Answer = () => {
  throw Object.assign(new Error("connect ECONNREFUSED 192.0.2.1:2375"), {
    code: "ECONNREFUSED",
  });
};
const countCalls = (part: string) =>
  docker.calls.filter((call) => call.includes(part)).length;

/** Let a round and what it starts finish, without moving the clock. */
const settle = async () => {
  for (let turn = 0; turn < 200; turn++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
};
const tick = async () => {
  service._tick();
  await settle();
};

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 11, 23, 21) });
  vi.resetModules();
  docker.calls = [];
  docker.mostAtOnce = 0;
  docker.answers = { [NAS]: dockerWith([]), [AWAY]: refuses };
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
    pass(1);
    service.expireLists(NAS);
    pass(1);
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

  it("keeps no history of a container it could not read", async () => {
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
    expect(kept()).toEqual([["notes", "old"]]);
    expect(persistSnapshot).toHaveBeenLastCalledWith(NAS, [
      expect.objectContaining({ name: "notes" }),
      expect.objectContaining({ name: "old" }),
    ]);
  });
});

describe("the machines", () => {
  it("reads its own from the kernel and another's from Docker", async () => {
    docker.answers[AWAY] = dockerWith([]);
    const [nas, workstation, ...others] = await service.getHosts();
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

  it("gives no figures of a machine that has gone away since", async () => {
    docker.answers[AWAY] = dockerWith([]);
    await tick();
    expect((await service.getHosts())[1].reachable).toBe(true);
    docker.answers[AWAY] = refuses;
    pass(40);
    await tick();
    expect((await service.getHosts())[1]).toMatchObject({
      reachable: false,
      error: "Docker refused the connection.",
      cores: null,
      memory: null,
    });
  });
});

describe("Docker's disk", () => {
  const walks = () => countCalls(`${NAS} /system/df`);
  const withDisk = (disk: Answer): Answer => {
    const rest = dockerWith([]);
    return (path) => (path === "/system/df" ? disk(path) : rest(path));
  };

  it("walks once in ten minutes, and names the device that failed", async () => {
    docker.answers[NAS] = withDisk(() => ({}));
    const { systems, failures } = await service.getAllSystemInfo();
    expect(systems).toEqual([
      expect.objectContaining({ deviceId: NAS, deviceName: "Synology NAS" }),
    ]);
    expect(failures).toEqual(["Workstation 2: Docker refused the connection."]);

    pass(590);
    await service.getAllSystemInfo();
    expect(walks()).toBe(1);
    pass(20);
    await service.getSystemInfo(NAS);
    expect(walks()).toBe(2);
  });

  it("answers 502 when every device failed, and does not walk at every poll", async () => {
    docker.answers[NAS] = withDisk(() => {
      throw new errors.DockerTimeoutError(90_000);
    });
    const failure = {
      statusCode: 502,
      message: expect.stringContaining(
        "Synology NAS: Docker did not answer in time.",
      ),
    };
    await expect(service.getAllSystemInfo()).rejects.toMatchObject(failure);
    pass(5);
    await expect(service.getAllSystemInfo()).rejects.toMatchObject(failure);
    await expect(service.getSystemInfo(NAS)).rejects.toMatchObject(failure);
    expect(walks()).toBe(1);

    docker.answers[NAS] = withDisk(() => ({}));
    pass(120);
    await expect(service.getSystemInfo(NAS)).resolves.toMatchObject({
      deviceId: NAS,
    });
  });

  it("answers 404 for a device without a Docker", async () => {
    await expect(service.getSystemInfo("raspi")).rejects.toMatchObject({
      statusCode: 404,
    });
  });
});

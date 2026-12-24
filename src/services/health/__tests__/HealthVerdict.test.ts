import { describe, expect, it } from "vitest";
import type { ContainerReading } from "../ContainerDirectory.ts";
import {
  judgeHealth,
  notProbedReason,
  type HealthSubject,
  type HealthSurroundings,
  type ProbeOutcome,
} from "../HealthVerdict.ts";

const NAS = "192.168.86.2";
const DEVICE_NAMES: Record<string, string> = {
  synology: "Synology NAS",
  workstation: "Workstation",
};

function subject(overrides: Partial<HealthSubject> = {}): HealthSubject {
  const id = overrides.id ?? "notes-service";
  return {
    id,
    name: "Notes",
    kind: "service",
    projectType: "Service",
    url: `http://${NAS}:5612`,
    device: "synology",
    dockerProject: id,
    watchdog: null,
    hasOwnClient: false,
    uncheckable: null,
    ...overrides,
  };
}

function container(
  overrides: Partial<ContainerReading> = {},
  publicPort = 5612,
): ContainerReading {
  return {
    id: "c0ffee",
    name: "notes-service",
    device: "synology",
    state: "running",
    status: "Up 2 days (healthy)",
    created: 0,
    ports: [{ ip: "0.0.0.0", privatePort: 80, publicPort, type: "tcp" }],
    lifecycle: null,
    protected: false,
    ...overrides,
  };
}

function surroundings(
  containers: ContainerReading[] | null,
  subjects: HealthSubject[] = [],
  localDevice: string | null = null,
): HealthSurroundings {
  return {
    containers: new Map(containers ? [["synology", containers]] : []),
    staleDevices: new Set(),
    subjects,
    localDevice,
    deviceName: (deviceId) => DEVICE_NAMES[deviceId] ?? deviceId,
    deviceOfHost: (hostname) => (hostname === NAS ? "synology" : null),
  };
}

const answered: ProbeOutcome = {
  healthy: true,
  error: null,
  checkedAt: "2026-12-24T05:33:07.000Z",
};
const refused: ProbeOutcome = {
  healthy: false,
  error: "Connection refused",
  checkedAt: "2026-12-24T05:33:07.000Z",
};

describe("notProbedReason", () => {
  it("never probes a library or a tool", () => {
    const library = subject({
      url: "",
      projectType: "Library",
      dockerProject: null,
    });
    expect(notProbedReason(library, surroundings(null))).toContain("A library");
    const tool = subject({ url: "", projectType: "Tool", dockerProject: null });
    expect(notProbedReason(tool, surroundings(null))).toContain("A tool");
  });

  it("never sends a localhost address of another machine to this one", () => {
    const tower = subject({
      url: "http://localhost:5619",
      device: "workstation",
    });
    expect(notProbedReason(tower, surroundings(null, [], "synology"))).toBe(
      "Its address is localhost, which only Workstation itself can reach",
    );
    expect(notProbedReason(tower, surroundings(null, [], null))).not.toBeNull();
    expect(
      notProbedReason(tower, surroundings(null, [], "workstation")),
    ).toBeNull();
  });

  it("asks an entry with a client of its own whatever its address is", () => {
    const mongo = subject({
      kind: "infrastructure",
      url: "",
      dockerProject: null,
      hasOwnClient: true,
    });
    expect(notProbedReason(mongo, surroundings(null))).toBeNull();
    expect(judgeHealth(mongo, refused, surroundings(null)).status).toBe("down");
    expect(
      notProbedReason(
        { ...mongo, uncheckable: "Not set up" },
        surroundings(null),
      ),
    ).toBe("Not set up");
  });
});

describe("judgeHealth", () => {
  it("is healthy when the entry's own container runs and its address answers", () => {
    const notes = subject();
    const verdict = judgeHealth(
      notes,
      answered,
      surroundings([container()], [notes]),
    );
    expect(verdict).toMatchObject({ status: "healthy", statusReason: null });
    expect(verdict.container).toEqual({
      name: "notes-service",
      device: "synology",
      state: "running",
      status: "Up 2 days (healthy)",
      health: "healthy",
      startedAt: null,
      finishedAt: null,
      exitCode: null,
      protected: false,
      stale: false,
    });
  });

  it("passes on when it started, how it ended and whether it is protected", () => {
    const { container: reading } = judgeHealth(
      subject(),
      answered,
      surroundings([
        container({
          protected: true,
          lifecycle: {
            startedAt: "2026-12-22T00:19:14Z",
            finishedAt: null,
            exitCode: 0,
            oomKilled: false,
            restartCount: 0,
            restartPolicy: "always",
            health: "healthy",
          },
        }),
      ]),
    );
    expect(reading).toMatchObject({
      startedAt: "2026-12-22T00:19:14Z",
      exitCode: 0,
      protected: true,
    });
  });

  it("is unknown until the first check", () => {
    expect(judgeHealth(subject(), null, surroundings(null))).toMatchObject({
      status: "unknown",
      statusReason: "Not checked yet",
    });
  });

  it("says since when a stopped container is stopped", () => {
    const stopped = container({
      state: "exited",
      status: "Exited (0) 6 weeks ago",
    });
    expect(
      judgeHealth(subject(), refused, surroundings([stopped])),
    ).toMatchObject({
      status: "down",
      statusReason: "Its container stopped 6 weeks ago (exit code 0)",
      container: { state: "exited" },
    });
    // A probe older than the stop does not keep it healthy
    expect(
      judgeHealth(subject(), answered, surroundings([stopped])).status,
    ).toBe("down");
  });

  it("is down in plain words when the address fails", () => {
    expect(
      judgeHealth(subject(), refused, surroundings(null)).statusReason,
    ).toBe("It refuses connections");
    expect(
      judgeHealth(
        subject(),
        { ...refused, error: "HTTP 502" },
        surroundings([container()]),
      ).statusReason,
    ).toBe("Its container runs, but it answers with an error (HTTP 502)");
  });

  it("never borrows a same-named container from another device", () => {
    const elsewhere = surroundings([container()]);
    expect(
      judgeHealth(subject({ device: "workstation" }), refused, elsewhere)
        .container,
    ).toBeNull();
  });

  it("keeps a watchdog-off entry visible: healthy when it answers, down when it is deployed, unmonitored when it isn't", () => {
    const studio = subject({
      id: "lm-studio",
      kind: "infrastructure",
      url: "http://192.168.86.99:1234",
      device: "workstation",
      dockerProject: null,
      watchdog: "off",
    });
    expect(judgeHealth(studio, answered, surroundings(null)).status).toBe(
      "healthy",
    );
    expect(judgeHealth(studio, refused, surroundings(null))).toMatchObject({
      status: "unmonitored",
      statusReason:
        "It refuses connections. Its alerts are off, so it may simply not be started",
    });
    expect(
      judgeHealth(
        subject({ watchdog: "off" }),
        refused,
        surroundings([container()]),
      ).status,
    ).toBe("down");
  });
});

describe("whose response it is", () => {
  const serverError = { ...refused, error: "HTTP 503" };

  it.each(["exited", "created", "paused", "restarting", "dead"])(
    "is never that of a container that is %s",
    (state) => {
      const itself = surroundings([container({ state }, 5612)]);
      for (const probe of [answered, refused, serverError])
        expect(judgeHealth(subject(), probe, itself)).toMatchObject({
          status: "down",
          isOwnResponse: false,
        });
    },
  );

  it("is its own failure between two starts, unless another has the port", () => {
    const own = container({ state: "restarting" }, 5612);
    const other = container({ id: "f00d", name: "old-client" }, 5612);
    const by = (containers: ContainerReading[]) =>
      judgeHealth(subject(), refused, surroundings(containers)).origin.by;
    expect(by([own])).toBe("own");
    expect(by([own, other])).toBe("other");
    expect(by([{ ...own, state: "exited" }])).toBe("other");
  });

  it("is its own when its container runs there, whether that works or fails", () => {
    const itself = surroundings([container({}, 5612)]);
    for (const probe of [answered, refused, serverError])
      expect(judgeHealth(subject(), probe, itself).isOwnResponse).toBe(true);
  });
});

describe("two entries at one address", () => {
  const tower = subject({
    id: "tower-client",
    name: "Tower Client",
    url: `http://${NAS}:3018`,
    device: "workstation",
    dockerProject: null,
  });
  const harvest = subject({
    id: "paper-harvest-client",
    name: "Paper Harvest",
    url: `http://${NAS}:3018`,
  });

  it("does not call an entry healthy for an unregistered container's answer", () => {
    const occupied = surroundings(
      [container({ name: "paper-harvest-client" }, 3018)],
      [tower],
    );
    expect(judgeHealth(tower, answered, occupied)).toMatchObject({
      status: "unmonitored",
      statusReason:
        "paper-harvest-client runs at its address, so nothing is known about Tower Client itself",
      container: null,
    });
  });

  it("gives the answer to the entry whose container runs there", () => {
    const occupied = surroundings(
      [container({ name: "paper-harvest-client" }, 3018)],
      [tower, harvest],
    );
    expect(judgeHealth(harvest, answered, occupied).status).toBe("healthy");
    expect(judgeHealth(tower, answered, occupied).statusReason).toContain(
      "Paper Harvest runs",
    );
  });

  it("calls a deployed entry down when another container took its port", () => {
    const missing = subject({ id: "old-client", url: `http://${NAS}:3018` });
    const occupied = surroundings(
      [container({ name: "paper-harvest-client" }, 3018)],
      [missing, harvest],
    );
    expect(judgeHealth(missing, answered, occupied).status).toBe("down");
  });

  it("gives nobody the answer of the container that publishes the port", () => {
    // Its container runs, on another port than the registry says
    const moved = subject({ id: "old-client", url: `http://${NAS}:3018` });
    const both = surroundings(
      [
        container({ name: "old-client" }, 3999),
        container({ name: "paper-harvest-client" }, 3018),
      ],
      [moved, harvest],
    );
    expect(judgeHealth(moved, answered, both)).toMatchObject({
      status: "down",
      statusReason: expect.stringContaining("Paper Harvest runs"),
      isOwnResponse: false,
    });
    expect(judgeHealth(harvest, answered, both).status).toBe("healthy");
  });

  it("knows a container reached through the ports of the one it shares a network with", () => {
    const torrents = subject({ id: "torrents", url: `http://${NAS}:8080` });
    const behindVpn = surroundings(
      [
        container({ name: "torrents", ports: [] }),
        container({ name: "vpn" }, 8080),
      ],
      [torrents],
    );
    expect(judgeHealth(torrents, answered, behindVpn).status).toBe("healthy");
  });

  it.each([
    ["an error", { ...refused, error: "HTTP 502" }],
    ["no connection", refused],
  ])(
    "blames only the owner of the address when it gives %s",
    (_name, failure) => {
      const occupied = surroundings(
        [container({ name: "paper-harvest-client" }, 3018)],
        [tower, harvest],
      );
      expect(judgeHealth(harvest, failure, occupied).status).toBe("down");
      expect(judgeHealth(tower, failure, occupied)).toMatchObject({
        status: "unmonitored",
        statusReason:
          "Paper Harvest runs at its address, so nothing is known about Tower Client itself",
      });
      const blind = surroundings(null, [tower, harvest]);
      for (const watchdog of [null, "off"]) {
        expect(judgeHealth({ ...tower, watchdog }, failure, blind).status).toBe(
          "unknown",
        );
      }
      expect(judgeHealth(harvest, failure, blind)).toMatchObject({
        status: "down",
        statusReason: expect.stringContaining("we can't tell which one"),
        isOwnResponse: false,
      });
    },
  );

  it("recognizes a container on the host's own network, which publishes no port", () => {
    const occupied = surroundings(
      [container({ name: "paper-harvest-client", ports: [] })],
      [tower, harvest],
    );
    expect(judgeHealth(tower, answered, occupied).status).toBe("unmonitored");
  });

  it("does not guess when the containers can't be read", () => {
    const blind = surroundings(null, [tower, harvest]);
    expect(judgeHealth(tower, answered, blind).status).toBe("unknown");
    expect(judgeHealth(harvest, answered, blind).status).toBe("unknown");
  });

  it("ignores a stopped container that still lists the port", () => {
    const stopped = surroundings(
      [container({ name: "paper-harvest-client", state: "exited" }, 3018)],
      [tower],
    );
    expect(judgeHealth(tower, answered, stopped).status).toBe("healthy");
  });
});

describe("a container list that is no longer current", () => {
  const stale = (
    containers: ContainerReading[],
    subjects: HealthSubject[] = [],
  ): HealthSurroundings => ({
    ...surroundings(containers, subjects),
    staleDevices: new Set(["synology"]),
  });
  const stopped = container({
    state: "exited",
    status: "Exited (0) 2 hours ago",
  });

  it("does not outweigh an answer of just now", () => {
    expect(judgeHealth(subject(), answered, stale([stopped]))).toMatchObject({
      status: "healthy",
      statusReason:
        "It answers. Docker last reported its container as stopped, and hasn't been read since",
      container: { state: "exited", stale: true },
    });
    const taken = container({ name: "paper-harvest-client" }, 5612);
    expect(judgeHealth(subject(), answered, stale([taken])).status).toBe(
      "healthy",
    );
  });

  it("still backs an answer, and still explains a failure", () => {
    const notes = subject();
    const twin = subject({ id: "notes-next", dockerProject: null });
    expect(
      judgeHealth(notes, answered, stale([container()], [notes, twin])).status,
    ).toBe("healthy");
    expect(judgeHealth(subject(), refused, stale([stopped]))).toMatchObject({
      status: "down",
      statusReason: "Its container stopped 2 hours ago (exit code 0)",
    });
    expect(
      judgeHealth(subject(), refused, stale([container()])).statusReason,
    ).toBe("It refuses connections");
  });

  it("counts over a check that is held for one more round", () => {
    const held = { ...answered, error: "Unconfirmed failure (1/2): Timeout" };
    expect(judgeHealth(subject(), held, stale([stopped])).status).toBe("down");
  });
});

describe("infrastructure containers", () => {
  const mongo = subject({
    id: "mongodb",
    name: "MongoDB",
    kind: "infrastructure",
    projectType: "Database",
    url: `http://${NAS}:27017`,
    dockerProject: null,
  });

  it("finds the container by the port it publishes", () => {
    const verdict = judgeHealth(
      mongo,
      answered,
      surroundings([container({ name: "supermongo" }, 27017)], [mongo]),
    );
    expect(verdict.status).toBe("healthy");
    expect(verdict.container?.name).toBe("supermongo");
  });

  it("does not take a registered project's container for its own", () => {
    const llama = subject({
      id: "llama-cpp",
      name: "Llama.cpp",
      kind: "infrastructure",
      url: `http://${NAS}:8080`,
      dockerProject: null,
    });
    const torrents = subject({
      id: "qbittorrent-service",
      name: "qBittorrent",
      url: `http://${NAS}:8080`,
    });
    const verdict = judgeHealth(
      llama,
      answered,
      surroundings(
        [container({ name: "qbittorrent-service" }, 8080)],
        [llama, torrents],
      ),
    );
    expect(verdict.container).toBeNull();
    expect(verdict.status).toBe("unmonitored");
  });
});

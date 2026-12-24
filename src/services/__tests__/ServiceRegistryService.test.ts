// ─── Registry health rounds ─────────────────────────────────
// How probes are sent: a bounded number at once, each with its own clock,
// one shared round, and no round at all for a refresh asked too soon.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { initializeRegistry } from "../../config.ts";
import type { VaultRegistry } from "../../types.ts";

const getAll = vi.hoisted(() => vi.fn(async (): Promise<unknown[]> => []));
vi.mock("../DockerStatsService.ts", () => ({ default: { getAll } }));

const { default: ServiceRegistryService } =
  await import("../ServiceRegistryService.ts");
const { default: InfrastructureRegistryService } =
  await import("../InfrastructureRegistryService.ts");

const DEVICES: VaultRegistry["devices"] = [
  { id: "synology", label: "NAS", type: "NAS", hostname: "10.9.9.2" },
  { id: "desk", label: "Desk", type: "Desktop", hostname: "10.9.9.3" },
];

function register(
  projects: VaultRegistry["projects"],
  infrastructure: VaultRegistry["infrastructure"] = [],
) {
  initializeRegistry({ projects, infrastructure, devices: DEVICES });
}

function project(id: string, url?: string, extra = {}) {
  return { id, label: id, url, dockerProject: id, ...extra };
}

const fetchMock = vi.fn();

beforeEach(() => {
  ServiceRegistryService._resetForTests();
  InfrastructureRegistryService._resetForTests();
  ServiceRegistryService.HEALTH_CHECK_RETRY_DELAY_MS = 0;
  fetchMock.mockReset();
  fetchMock.mockImplementation(async () => Response.json({ status: "ok" }));
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("a health round", () => {
  it("sends at most 8 probes at once and does not count the queue as response time", async () => {
    vi.useFakeTimers();
    let active = 0;
    let peak = 0;
    fetchMock.mockImplementation(async () => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 20));
      active--;
      return Response.json({});
    });
    register(
      Array.from({ length: 40 }, (_, index) =>
        project(`s${index}`, `http://10.9.9.2:${5000 + index}`),
      ),
    );

    const round = ServiceRegistryService.checkAll();
    await vi.advanceTimersByTimeAsync(100);
    const statuses = await round;
    expect(peak).toBe(8);
    expect(statuses.every((status) => status.healthy)).toBe(true);
    // Five batches of 20 ms: the last probes waited 80 ms for a slot
    expect(new Set(statuses.map((status) => status.responseTimeMs))).toEqual(
      new Set([20]),
    );
  });

  it("never probes what has no address or only its own machine reaches", async () => {
    register([
      project("a-library", undefined, {
        projectType: "Library",
        dockerProject: undefined,
      }),
      project("tower-service", "http://localhost:5619", {
        device: "desk",
        dockerProject: undefined,
      }),
      project("notes-service", "http://10.9.9.2:5612"),
    ]);

    const statuses = await ServiceRegistryService.checkAll();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(
      statuses.map(({ id, status, healthy, checkedAt }) => [
        id,
        status,
        healthy,
        checkedAt === null,
      ]),
    ).toEqual([
      ["a-library", "unmonitored", false, true],
      ["tower-service", "unmonitored", false, true],
      ["notes-service", "healthy", true, false],
    ]);
  });

  it("reports no response time for a failed check, and confirms a failure before calling it down", async () => {
    register([project("notes-service", "http://10.9.9.2:5612")]);
    await ServiceRegistryService.checkAll();

    fetchMock.mockImplementation(async () => new Response("", { status: 502 }));
    const [held] = await ServiceRegistryService.checkAll();
    expect(held).toMatchObject({
      status: "healthy",
      healthy: true,
      responseTimeMs: null,
      statusReason: "It missed its last check and is being checked again",
    });
    const [down] = await ServiceRegistryService.checkAll();
    expect(down).toMatchObject({
      status: "down",
      healthy: false,
      responseTimeMs: null,
      statusReason: "It answers with an error (HTTP 502)",
    });
  });

  it("forgets an answer when the registry moves the address", async () => {
    register([project("notes-service", "http://10.9.9.2:5612")]);
    await ServiceRegistryService.checkAll();
    register([project("notes-service", "http://10.9.9.3:5612")]);
    expect(ServiceRegistryService.list()[0].status).toBe("unknown");
  });
});

describe("refresh", () => {
  it("joins a running round and answers from a fresh one", async () => {
    register([project("notes-service", "http://10.9.9.2:5612")]);
    await Promise.all([
      ServiceRegistryService.checkAll(),
      ServiceRegistryService.refresh(),
      ServiceRegistryService.refresh(),
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const cached = await ServiceRegistryService.refresh();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(cached[0].status).toBe("healthy");

    vi.useFakeTimers({ now: Date.now() + 16_000, toFake: ["Date"] });
    await ServiceRegistryService.refresh();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe("infrastructure", () => {
  it("asks an unfamiliar type over HTTP when it names a health path, and says so when it can't be checked", async () => {
    register(
      [project("notes-service", "http://10.9.9.2:5612")],
      [
        {
          id: "mail",
          label: "Mail",
          type: "mail",
          url: "http://10.9.9.2:8025",
          healthPath: "/livez",
        },
        {
          id: "queue",
          label: "Queue",
          type: "queue",
          url: "http://10.9.9.2:6000",
        },
      ],
    );
    const [mail, queue] = await InfrastructureRegistryService.checkAll();
    expect(fetchMock).toHaveBeenCalledWith(
      "http://10.9.9.2:8025/livez",
      expect.anything(),
    );
    expect(mail.status).toBe("healthy");
    expect(queue).toMatchObject({
      status: "unmonitored",
      statusReason:
        'Nothing here knows how to check infrastructure of type "queue"',
    });
  });

  it("maps watchdog from the registry", async () => {
    fetchMock.mockRejectedValue(new TypeError("fetch failed"));
    register(
      [project("notes-service", "http://10.9.9.2:5612")],
      [
        {
          id: "lm-studio",
          label: "LM Studio",
          type: "inference",
          url: "http://10.9.9.3:1234",
          device: "desk",
          watchdog: "off",
        },
      ],
    );
    const [studio] = await InfrastructureRegistryService.checkAll();
    expect(studio.status).toBe("unmonitored");
  });
});

describe("containers", () => {
  it("shows a container stopped since the last probe as down", async () => {
    register([project("notes-service", "http://10.9.9.2:5612")]);
    getAll.mockResolvedValueOnce([
      {
        name: "notes-service",
        device: "synology",
        state: "exited",
        status: "Exited (1) 5 seconds ago",
        ports: [],
      },
    ]);
    const [notes] = await ServiceRegistryService.checkAll();
    expect(notes).toMatchObject({
      status: "down",
      healthy: false,
      responseTimeMs: null,
      statusReason: "Its container stopped 5 seconds ago (exit code 1)",
    });
  });

  it("goes by the answer once Docker's list is minutes old", async () => {
    vi.useFakeTimers({ now: Date.now(), toFake: ["Date"] });
    register([project("notes-service", "http://10.9.9.2:5612")]);
    // The collector serves its last list while Docker doesn't answer
    const lastList = [
      {
        name: "notes-service",
        device: "synology",
        state: "exited",
        status: "Exited (0) 2 hours ago",
        ports: [],
      },
    ];
    getAll.mockResolvedValue(lastList);
    const seen: string[] = [];
    for (let round = 0; round < 5; round++) {
      seen.push((await ServiceRegistryService.checkAll())[0].status);
      vi.setSystemTime(Date.now() + 60_000);
    }
    getAll.mockResolvedValue([]);
    expect(seen).toEqual(["down", "down", "down", "down", "healthy"]);
  });

  it("never passes on what another project's container answers", async () => {
    register([
      project("notes-service", "http://10.9.9.2:5612"),
      project("old-client", "http://10.9.9.2:5612"),
    ]);
    fetchMock.mockImplementation(async () =>
      Response.json({ secretOfNotes: true }, { status: 503 }),
    );
    getAll.mockResolvedValueOnce([
      {
        name: "notes-service",
        device: "synology",
        state: "running",
        status: "Up 2 days",
        ports: [{ publicPort: 5612 }],
      },
    ]);
    const [notes, old] = await ServiceRegistryService.checkAll();
    expect(notes).toMatchObject({
      status: "down",
      error: "HTTP 503",
      metadata: { secretOfNotes: true },
    });
    expect(old).toMatchObject({
      status: "down",
      error:
        "notes-service runs at its address, so nothing is known about old-client itself",
      metadata: null,
    });
  });

  it.each([
    ["fails", 503],
    ["works", 200],
  ])(
    "shows a stopped project nothing of a replacement that %s",
    async (_name, httpStatus) => {
      register([
        project("notes-service", "http://10.9.9.2:5612"),
        project("old-client", "http://10.9.9.2:5612"),
      ]);
      fetchMock.mockImplementation(async () =>
        Response.json({ version: "9.9.9" }, { status: httpStatus }),
      );
      const ports = [{ publicPort: 5612 }];
      getAll.mockResolvedValueOnce([
        {
          name: "notes-service",
          device: "synology",
          state: "running",
          status: "Up 2 days",
          ports,
        },
        {
          name: "old-client",
          device: "synology",
          state: "exited",
          status: "Exited (0) 6 weeks ago",
          ports,
        },
      ]);
      const [notes, old] = await ServiceRegistryService.checkAll();
      expect(notes.metadata).toEqual({ version: "9.9.9" });
      const stopped = "Its container stopped 6 weeks ago (exit code 0)";
      expect(old).toMatchObject({
        status: "down",
        statusReason: stopped,
        healthy: false,
        responseTimeMs: null,
        metadata: null,
        error: stopped,
      });
      expect(JSON.stringify(old)).not.toMatch(/503|9\.9\.9/);
    },
  );

  it("does not hold a project up on what its predecessor answered", async () => {
    register([project("notes-service", "http://10.9.9.2:5612")]);
    const ports = [{ publicPort: 5612 }];
    const running = {
      device: "synology",
      state: "running",
      status: "Up",
      ports,
    };
    fetchMock.mockImplementation(async () =>
      Response.json({ version: "9.9.9" }),
    );
    getAll.mockResolvedValueOnce([{ ...running, name: "old-client" }]);
    expect((await ServiceRegistryService.checkAll())[0].status).toBe("down");

    // The port is its own now, and it doesn't answer yet
    fetchMock.mockImplementation(async () => new Response("", { status: 502 }));
    getAll.mockResolvedValueOnce([{ ...running, name: "notes-service" }]);
    expect((await ServiceRegistryService.checkAll())[0]).toMatchObject({
      status: "down",
      metadata: null,
      error: "HTTP 502",
    });
  });
});

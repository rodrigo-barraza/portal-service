// ─── Health rounds beside a Docker ──────────────────────────
// What a round's verdicts know of the containers, from a start on, and
// whose answer they pass on. Each test loads the services anew: what was
// read of a Docker stays in the module.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hosts = await vi.hoisted(
  () => import("../../docker/__tests__/FakeDockerHosts.ts"),
);
const { NAS, docker, dockerWith, listed, refuses, settle } = hosts;
vi.mock("../../../wrappers/DockerClient.ts", () => hosts.dockerClientModule);

const MINUTE = 60_000;
const ADDRESS = "http://10.9.9.2:5612";
const fetchMock = vi.fn();
let rounds: typeof import("../../ServiceRegistryService.ts").default;
let directory: typeof import("../ContainerDirectory.ts");

/** A container that publishes the port of `ADDRESS`. */
const publishing = (name: string, state?: string, status?: string) => ({
  ...listed(name, state, status),
  Ports: [{ PublicPort: 5612 }],
});

const answers = (status: number, body: object = { version: "9.9.9" }) =>
  fetchMock.mockImplementation(async () => Response.json(body, { status }));

async function register(urls: Record<string, string>) {
  const { initializeRegistry } = await import("../../../config.ts");
  initializeRegistry({
    projects: Object.entries(urls).map(([id, url]) => ({
      id,
      label: id,
      url,
      dockerProject: id,
    })),
    infrastructure: [],
    devices: [
      {
        id: NAS,
        label: "NAS",
        type: "NAS",
        hostname: "10.9.9.2",
        dockerApi: "unix:///docker.sock",
      },
    ],
  });
}

/**
 * Have the containers of now known, as an open page does between two rounds.
 * With `inspect`, that is what Docker says of each beyond the list.
 */
async function takeContainersOver(
  containers: ReturnType<typeof listed>[],
  inspect?: (path: string) => unknown,
) {
  const answers = dockerWith(containers);
  docker.answers[NAS] = (path) =>
    inspect && /^\/containers\/\w+\/json/.test(path) && !path.includes("all=")
      ? inspect(path)
      : answers(path);
  pass(MINUTE / 2);
  await directory.refreshContainers();
  await settle();
  await directory.refreshContainers();
}

const pass = (milliseconds: number) =>
  vi.setSystemTime(Date.now() + milliseconds);

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 11, 23, 21) });
  vi.resetModules();
  hosts.reset();
  answers(200);
  vi.stubGlobal("fetch", fetchMock);
  ({ default: rounds } = await import("../../ServiceRegistryService.ts"));
  directory = await import("../ContainerDirectory.ts");
  rounds.HEALTH_CHECK_RETRY_DELAY_MS = 0;
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("the containers a round knows", () => {
  it("has them in the first round after a start", async () => {
    await register({ "notes-service": ADDRESS });
    docker.answers[NAS] = dockerWith([
      publishing("notes-service", "exited", "Exited (1) 5 seconds ago"),
    ]);
    const [notes] = await rounds.checkAll();
    expect(notes).toMatchObject({
      status: "down",
      healthy: false,
      responseTimeMs: null,
      statusReason: "Its container stopped 5 seconds ago (exit code 1)",
    });
  });

  it("says nothing of them while their Docker was never read", async () => {
    vi.useFakeTimers({
      toFake: ["Date", "setTimeout", "clearTimeout"],
      now: Date.UTC(2026, 11, 23, 21),
    });
    await register({
      "notes-service": ADDRESS,
      "broken-service": "http://10.9.9.2:5613",
      "first-twin": "http://10.9.9.2:5614",
      "second-twin": "http://10.9.9.2:5614",
    });
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes(":5613"))
        throw new TypeError("fetch failed", {
          cause: { code: "ECONNREFUSED" },
        });
      return Response.json({});
    });
    let answer = (_: unknown) => {};
    const list = new Promise((resolve) => (answer = resolve));
    docker.answers[NAS] = (path) =>
      path.startsWith("/containers/json") ? list : dockerWith([])(path);

    const first = rounds.checkAll();
    await vi.advanceTimersByTimeAsync(1_500);
    const statuses = await first;
    expect(
      statuses.map(({ id, status, statusReason }) => [
        id,
        status,
        statusReason,
      ]),
    ).toEqual([
      ["notes-service", "healthy", null],
      // Its address was asked, and that is all there is to go by
      ["broken-service", "down", "It refuses connections"],
      ["first-twin", "unknown", expect.stringContaining("can't tell")],
      ["second-twin", "unknown", expect.stringContaining("can't tell")],
    ]);
    expect(statuses.every(({ container }) => container === null)).toBe(true);

    // The next one has what came in after the wait
    answer([
      publishing("notes-service"),
      listed("broken-service", "exited", "Exited (137) 2 hours ago"),
    ]);
    await settle();
    const second = rounds.checkAll();
    await vi.advanceTimersByTimeAsync(0);
    const [notes, broken] = await second;
    expect(notes.container?.state).toBe("running");
    expect(broken.statusReason).toBe(
      "Its container stopped 2 hours ago (exit code 137)",
    );
  });

  it("goes by the lists taken beside it, not by those from before", async () => {
    await register({ "notes-service": ADDRESS });
    docker.answers[NAS] = dockerWith([publishing("notes-service")]);
    expect((await rounds.checkAll())[0].status).toBe("healthy");
    docker.answers[NAS] = dockerWith([
      publishing("notes-service", "exited", "Exited (0) 9 seconds ago"),
    ]);
    fetchMock.mockImplementation(async () => {
      await settle();
      return Response.json({}, { status: 502 });
    });
    pass(MINUTE);
    expect((await rounds.checkAll())[0].statusReason).toBe(
      "Its container stopped 9 seconds ago (exit code 0)",
    );
  });

  it("goes by the answer once a list is minutes old, and not before", async () => {
    await register({ "notes-service": ADDRESS });
    docker.answers[NAS] = dockerWith([
      publishing("notes-service", "exited", "Exited (0) 2 hours ago"),
    ]);
    const seen: string[] = [];
    for (let round = 0; round < 5; round++) {
      seen.push((await rounds.checkAll())[0].status);
      docker.answers[NAS] = refuses;
      pass(MINUTE);
    }
    expect(seen).toEqual(["down", "down", "down", "down", "healthy"]);
  });
});

describe("whose answer is passed on", () => {
  it("never passes on what another project's container answers", async () => {
    await register({ "notes-service": ADDRESS, "old-client": ADDRESS });
    answers(503);
    docker.answers[NAS] = dockerWith([publishing("notes-service")]);
    const [notes, old] = await rounds.checkAll();
    expect(notes).toMatchObject({
      status: "down",
      error: "HTTP 503",
      metadata: { version: "9.9.9" },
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
      await register({ "notes-service": ADDRESS, "old-client": ADDRESS });
      answers(httpStatus);
      docker.answers[NAS] = dockerWith([
        publishing("notes-service"),
        publishing("old-client", "exited", "Exited (0) 6 weeks ago"),
      ]);
      const [notes, old] = await rounds.checkAll();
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
    await register({ "notes-service": ADDRESS });
    docker.answers[NAS] = dockerWith([publishing("old-client")]);
    expect((await rounds.checkAll())[0].status).toBe("down");

    // The port is its own now, and it doesn't answer yet
    answers(502, { version: "1.0.0" });
    await takeContainersOver([publishing("notes-service")]);
    expect((await rounds.checkAll())[0]).toMatchObject({
      status: "down",
      metadata: { version: "1.0.0" },
      error: "HTTP 502",
    });
  });

  // Its container was started, or the one that answered is gone
  it.each([
    ["fails", 503, [publishing("old-client")]],
    ["works", 200, [publishing("old-client")]],
    ["works", 200, []],
  ])(
    "shows nothing, until it is asked itself, of a predecessor that %s (%d)",
    async (_name, httpStatus, containers) => {
      await register({ "notes-service": ADDRESS, "old-client": ADDRESS });
      answers(httpStatus);
      docker.answers[NAS] = dockerWith([
        publishing("notes-service"),
        publishing("old-client", "exited", "Exited (0) 6 weeks ago"),
      ]);
      await rounds.checkAll();

      await register({ "old-client": ADDRESS });
      await takeContainersOver(containers);
      const [old] = rounds.list();
      expect(old).toMatchObject({
        status: "unknown",
        statusReason: "Not checked yet",
        healthy: false,
        responseTimeMs: null,
        metadata: null,
        error: "Not checked yet",
        checkedAt: null,
      });

      answers(200, { version: "1.0.0" });
      expect((await rounds.checkAll())[0]).toMatchObject({
        status: "healthy",
        metadata: { version: "1.0.0" },
      });
    },
  );

  it("asks a container anew that took the place of its own namesake", async () => {
    await register({ "notes-service": ADDRESS });
    docker.answers[NAS] = dockerWith([publishing("notes-service")]);
    expect((await rounds.checkAll())[0].status).toBe("healthy");

    // As a deploy does: the same name, another container
    const next = { ...publishing("notes-service"), Id: "2".repeat(64) };
    await takeContainersOver([next]);
    expect(rounds.list()[0]).toMatchObject({
      status: "unknown",
      metadata: null,
    });
    answers(502, {});
    expect((await rounds.checkAll())[0]).toMatchObject({
      status: "down",
      healthy: false,
      metadata: {},
      error: "HTTP 502",
    });
  });

  it("keeps the failure of a container that keeps restarting", async () => {
    await register({ "notes-service": ADDRESS });
    answers(502);
    docker.answers[NAS] = dockerWith([
      publishing("notes-service", "restarting", "Restarting (1) 1 second ago"),
    ]);
    expect((await rounds.checkAll())[0].status).toBe("down");
    await takeContainersOver([publishing("notes-service")]);
    expect(rounds.list()[0].status).toBe("down");
  });

  describe("in a round that another probe holds up", () => {
    /** The project's answer is in when `change` happens, and the round goes on. */
    async function roundWith(change: () => Promise<void>) {
      const answer = fetchMock.getMockImplementation()!;
      let release = () => {};
      const held = new Promise<void>((resolve) => (release = resolve));
      fetchMock.mockImplementation(async (url: string) => {
        if (url.includes(":5613")) await held;
        return answer(url);
      });
      const round = rounds.checkAll();
      await settle();
      await change();
      release();
      const [notes] = await round;
      fetchMock.mockImplementation(answer);
      return notes;
    }
    const notChecked = {
      status: "unknown",
      statusReason: "Not checked yet",
      healthy: false,
      responseTimeMs: null,
      metadata: null,
    };
    const next = { ...publishing("notes-service"), Id: "2".repeat(64) };
    const startedNow = () => ({
      State: { Running: true, StartedAt: new Date().toISOString() },
    });

    beforeEach(() =>
      register({
        "notes-service": ADDRESS,
        "slow-service": "http://10.9.9.2:5613",
      }),
    );

    it("gives a container nothing that was asked before it started", async () => {
      docker.answers[NAS] = dockerWith([publishing("notes-service")]);
      const replaced = await roundWith(() =>
        takeContainersOver([next], startedNow),
      );
      expect(replaced).toMatchObject(notChecked);

      pass(MINUTE);
      const [notes] = await rounds.checkAll();
      expect(notes).toMatchObject({ status: "healthy", healthy: true });
    });

    it("goes by when it was created while Docker says no more of it", async () => {
      docker.answers[NAS] = dockerWith([publishing("notes-service")]);
      const Created = Date.now() / 1000 + 10;
      const created = await roundWith(() =>
        takeContainersOver([{ ...next, Created } as typeof next], refuses),
      );
      expect(created).toMatchObject(notChecked);
    });

    it("gives a project without a container nothing of one that has gone", async () => {
      docker.answers[NAS] = dockerWith([publishing("old-client")]);
      expect((await rounds.checkAll())[0].status).toBe("down");
      pass(MINUTE);
      expect(await roundWith(() => takeContainersOver([]))).toMatchObject(
        notChecked,
      );
    });

    it("keeps the failure of one that restarted meanwhile", async () => {
      answers(502);
      docker.answers[NAS] = dockerWith([publishing("notes-service")]);
      expect((await rounds.checkAll())[0].status).toBe("down");
      pass(MINUTE);
      const again = await roundWith(() =>
        takeContainersOver(
          [publishing("notes-service", "running", "Up 1 second")],
          startedNow,
        ),
      );
      expect(again).toMatchObject({ status: "down", error: "HTTP 502" });
    });
  });
});

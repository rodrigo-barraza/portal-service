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

const pass = (milliseconds: number) =>
  vi.setSystemTime(Date.now() + milliseconds);

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 11, 23, 21) });
  vi.resetModules();
  hosts.reset();
  answers(200);
  vi.stubGlobal("fetch", fetchMock);
  ({ default: rounds } = await import("../../ServiceRegistryService.ts"));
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
    docker.answers[NAS] = dockerWith([publishing("notes-service")]);
    pass(MINUTE);
    expect((await rounds.checkAll())[0]).toMatchObject({
      status: "down",
      metadata: { version: "1.0.0" },
      error: "HTTP 502",
    });
  });
});

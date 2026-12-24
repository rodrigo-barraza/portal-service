// ── Docker's disk use, read by the service itself ──

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hosts = await vi.hoisted(() => import("./FakeDockerHosts.ts"));
const { AWAY, NAS, countCalls, docker, dockerWith, except, hangs, settle } =
  hosts;

vi.mock("../../../config.ts", () => hosts.config);
vi.mock("../../../wrappers/DockerClient.ts", () => hosts.dockerClientModule);
// The real one takes as long as this machine's own disk does.
vi.mock("../HostReader.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../HostReader.ts")>()),
  readVolume: async () => null,
}));
vi.mock("../../ContainerMetricsService.ts", () => ({
  PERSIST_INTERVAL_MS: 30_000,
  default: { persistSnapshot: async () => {} },
}));

let service: typeof import("../../DockerStatsService.ts").default;
let errors: typeof import("../../../wrappers/DockerErrors.ts");

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 11, 23, 21) });
  vi.resetModules();
  hosts.reset();
  ({ default: service } = await import("../../DockerStatsService.ts"));
  errors = await import("../../../wrappers/DockerErrors.ts");
});
afterEach(() => void vi.useRealTimers());

const MINUTE = 60_000;
const pass = (minutes: number) =>
  vi.setSystemTime(Date.now() + minutes * MINUTE);
const tick = async () => {
  service._tick();
  await settle();
};
/** The lists of the first round tell which Dockers there are to walk. */
const start = async () => {
  await tick();
  await tick();
};
const walks = (id = NAS) => countCalls(`${id} /system/df`);
const withDisk = (disk: () => unknown) =>
  except("/system/df", disk, dockerWith([]));
const timesOut = () => {
  throw new errors.DockerTimeoutError(90_000);
};

const NOT_YET = "The disk has not been measured yet.";
const AT_START = { collectedAt: "2026-12-23T21:00:00.000Z" };

describe("a walk of the disk", () => {
  it("is not waited for: before the first there is nothing to show", async () => {
    expect(() => service.getSystemInfo(NAS)).toThrow(NOT_YET);
    expect(() => service.getAllSystemInfo()).toThrow(NOT_YET);
    docker.answers[NAS] = withDisk(() => hangs(""));
    await start();
    expect(walks()).toBe(1);
    expect(() => service.getSystemInfo(NAS)).toThrow(NOT_YET);
    // One that is away does not make the answer a failure
    expect(() => service.getAllSystemInfo()).toThrow(NOT_YET);
  });

  it("is only ever begun by the timer", async () => {
    vi.useFakeTimers({
      toFake: ["Date", "setInterval", "clearInterval"],
      now: Date.UTC(2026, 11, 23, 21),
    });
    service.startCollector();
    await settle();
    // The list is in, so the disk is due; somebody opens the page.
    service.noteDemand();
    await service.getAll();
    expect(() => service.getSystemInfo(NAS)).toThrow(NOT_YET);
    await service.renewLists();
    await settle();
    expect(walks()).toBe(0);

    vi.advanceTimersByTime(5000);
    await settle();
    expect(walks()).toBe(1);
    service.stopCollector();
  });

  it("is shown with its time, and the devices without one are named", async () => {
    await start();
    expect(service.getSystemInfo(NAS)).toMatchObject({
      deviceId: NAS,
      ...AT_START,
    });
    expect(service.getAllSystemInfo()).toEqual({
      systems: [
        expect.objectContaining({
          deviceId: NAS,
          deviceName: "Synology NAS",
          ...AT_START,
        }),
      ],
      failures: ["Workstation 2: Docker refused the connection."],
    });
  });

  it("is taken every six hours", async () => {
    await start();
    pass(359);
    await tick();
    expect(walks()).toBe(1);
    pass(1);
    await tick();
    expect(walks()).toBe(2);
  });

  it("leaves the last one in place while it runs, and when it fails", async () => {
    await start();
    let fail = () => {};
    docker.answers[NAS] = withDisk(
      () =>
        new Promise((_, reject) => {
          fail = () => reject(new errors.DockerTimeoutError(90_000));
        }),
    );
    pass(360);
    await tick();
    expect(walks()).toBe(2);
    expect(service.getSystemInfo(NAS)).toMatchObject(AT_START);
    fail();
    await settle();
    expect(service.getSystemInfo(NAS)).toMatchObject(AT_START);
  });

  it("waits until the disk before it is done", async () => {
    let finish = () => {};
    docker.answers[NAS] = withDisk(
      () => new Promise((resolve) => (finish = () => resolve({}))),
    );
    docker.answers[AWAY] = dockerWith([]);
    await start();
    await tick();
    expect([walks(NAS), walks(AWAY)]).toEqual([1, 0]);
    finish();
    await settle();
    expect([walks(NAS), walks(AWAY)]).toEqual([1, 1]);
  });

  it("is tried again half an hour after it failed", async () => {
    docker.answers[NAS] = withDisk(timesOut);
    await start();
    const failure = expect.objectContaining({
      statusCode: 502,
      message: expect.stringContaining(
        "Synology NAS: Docker did not answer in time.",
      ),
    });
    expect(() => service.getAllSystemInfo()).toThrow(failure);
    expect(() => service.getSystemInfo(NAS)).toThrow(failure);

    docker.answers[NAS] = dockerWith([]);
    pass(29);
    await tick();
    expect(walks()).toBe(1);
    pass(1);
    await tick();
    expect(service.getSystemInfo(NAS)).toMatchObject({ deviceId: NAS });
  });

  it("is taken as soon as a device that was away is back", async () => {
    await start();
    expect(() => service.getSystemInfo(AWAY)).toThrow(
      /Docker refused the connection\./,
    );
    expect(walks(AWAY)).toBe(0);
    docker.answers[AWAY] = dockerWith([]);
    pass(1);
    await tick();
    await tick();
    expect(service.getSystemInfo(AWAY)).toMatchObject({ deviceId: AWAY });
  });

  it("is not shown for another Docker under the same device", async () => {
    docker.answers[AWAY] = dockerWith([]);
    await start();
    expect(service.getSystemInfo(AWAY)).toMatchObject({ deviceId: AWAY });
    hosts.moveWorkstation();
    docker.answers.replacement = hangs;
    expect(() => service.getSystemInfo(AWAY)).toThrow(NOT_YET);
  });

  it("is not looked for on a device without a Docker", () => {
    expect(() => service.getSystemInfo("raspi")).toThrow(
      expect.objectContaining({ statusCode: 404 }),
    );
  });
});

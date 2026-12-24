// ── Docker's disk use, read by the service itself ──

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hosts = await vi.hoisted(() => import("./FakeDockerHosts.ts"));
const {
  AWAY,
  NAS,
  countCalls,
  docker,
  dockerWith,
  except,
  hangs,
  isDone,
  settle,
} = hosts;

vi.mock("../../../config.ts", () => hosts.config);
vi.mock("../../../wrappers/DockerClient.ts", () => hosts.dockerClientModule);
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

describe("a walk of the disk", () => {
  it("is never begun by a request, which joins the first one planned", async () => {
    const one = service.getSystemInfo(NAS);
    const all = service.getAllSystemInfo();
    expect(await isDone(Promise.race([one, all]))).toBe(false);
    expect(walks()).toBe(0);

    await start();
    await expect(one).resolves.toMatchObject({
      deviceId: NAS,
      collectedAt: "2026-12-23T21:00:00.000Z",
    });
    await expect(all).resolves.toEqual({
      systems: [
        expect.objectContaining({
          deviceId: NAS,
          deviceName: "Synology NAS",
          collectedAt: "2026-12-23T21:00:00.000Z",
        }),
      ],
      failures: ["Workstation 2: Docker refused the connection."],
    });
    expect(walks()).toBe(1);
  });

  it("is taken every six hours, whoever asks in between", async () => {
    await start();
    pass(359);
    service.expireLists();
    await service.getSystemInfo(NAS);
    await tick();
    expect(walks()).toBe(1);
    pass(1);
    await tick();
    expect(walks()).toBe(2);
  });

  it("leaves the last one in place while it runs, and when it fails", async () => {
    await start();
    const last = { collectedAt: "2026-12-23T21:00:00.000Z" };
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
    await expect(service.getSystemInfo(NAS)).resolves.toMatchObject(last);
    fail();
    await settle();
    await expect(service.getSystemInfo(NAS)).resolves.toMatchObject(last);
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
    const failure = {
      statusCode: 502,
      message: expect.stringContaining(
        "Synology NAS: Docker did not answer in time.",
      ),
    };
    await expect(service.getAllSystemInfo()).rejects.toMatchObject(failure);
    await expect(service.getSystemInfo(NAS)).rejects.toMatchObject(failure);

    docker.answers[NAS] = dockerWith([]);
    pass(29);
    await tick();
    expect(walks()).toBe(1);
    pass(1);
    await tick();
    await expect(service.getSystemInfo(NAS)).resolves.toMatchObject({
      deviceId: NAS,
    });
  });

  it("is taken as soon as a device that was away is back", async () => {
    await start();
    await expect(service.getSystemInfo(AWAY)).rejects.toMatchObject({
      message: expect.stringContaining("Docker refused the connection."),
    });
    expect(walks(AWAY)).toBe(0);
    docker.answers[AWAY] = dockerWith([]);
    pass(1);
    await tick();
    await tick();
    await expect(service.getSystemInfo(AWAY)).resolves.toMatchObject({
      deviceId: AWAY,
    });
  });

  it("is not shown for another Docker under the same device", async () => {
    docker.answers[AWAY] = dockerWith([]);
    await start();
    await service.getSystemInfo(AWAY);
    hosts.moveWorkstation();
    docker.answers.replacement = hangs;
    expect(await isDone(service.getSystemInfo(AWAY))).toBe(false);
  });

  it("is not looked for on a device without a Docker", async () => {
    await expect(service.getSystemInfo("raspi")).rejects.toMatchObject({
      statusCode: 404,
    });
  });
});

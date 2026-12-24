import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DockerTimeoutError } from "../../../wrappers/DockerErrors.ts";
import { FiguresReader, type DockerGet } from "../FiguresReader.ts";

const ID = "a".repeat(64);
const OTHER = "b".repeat(64);
const HOST_MEMORY = 8_000;
const CORES = 8;

/** Processor time in milliseconds, and the machine's clock beside it. */
let machine: { now: number; busy: number; received: number };
let previousFrame: object;
let oneShotKnown: boolean;
let calls: Array<{ path: string; timeout?: number }>;

const cpuFrame = () => ({
  cpu_usage: { total_usage: machine.busy * 1e6 },
  system_cpu_usage: machine.now * CORES * 1e6,
  online_cpus: CORES,
});

/** Let time go by while the container keeps `cores` of them busy. */
function work(milliseconds: number, cores: number): void {
  machine.now += milliseconds;
  machine.busy += milliseconds * cores;
  machine.received += milliseconds;
  vi.setSystemTime(Date.now() + milliseconds);
}

/** Docker's answer; the second of two samples comes a second later. */
const answer = (path: string, coresMeanwhile = 1): object => {
  const oneShot = oneShotKnown && path.includes("one-shot=true");
  previousFrame = oneShot
    ? { preread: "0001-01-01T00:00:00Z", precpu_stats: { cpu_usage: {} } }
    : { preread: new Date().toISOString(), precpu_stats: cpuFrame() };
  if (!oneShot) work(1000, coresMeanwhile);
  return {
    read: new Date().toISOString(),
    cpu_stats: cpuFrame(),
    ...previousFrame,
    memory_stats: { usage: 1000, limit: 4000, stats: {} },
    networks: { eth0: { rx_bytes: machine.received, tx_bytes: 0 } },
  };
};

let docker: (path: string) => object;
const get: DockerGet = async <T>(
  path: string,
  { timeout }: { timeout?: number } = {},
) => {
  calls.push({ path, timeout });
  return docker(path) as T;
};
let reader: FiguresReader;
const read = (id = ID) => reader.read(get, id, HOST_MEMORY);
const asked = () =>
  calls
    .splice(0)
    .map(({ path }) => (path.includes("one-shot=true") ? "one" : "two"));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 11, 23, 21) });
  machine = { now: 1_000_000, busy: 50_000, received: 0 };
  oneShotKnown = true;
  calls = [];
  docker = answer;
  reader = new FiguresReader();
});
afterEach(() => void vi.useRealTimers());

describe("the processor share", () => {
  it("is measured at the first look, from both of Docker's samples", async () => {
    expect(await read()).toMatchObject({
      statsAvailable: true,
      statsError: null,
      cpu: { percent: 100, cores: CORES },
      memory: { used: 1000, limited: true },
      network: { rxRate: null },
    });
    expect(calls).toEqual([
      { path: `/containers/${ID}/stats?stream=false`, timeout: 15_000 },
    ]);
  });

  it("is measured from the kept sample after that, with one of Docker's", async () => {
    await read();
    work(5000, 2.5);
    calls = [];
    expect(await read()).toMatchObject({
      cpu: { percent: 250, cores: CORES },
      network: { rxRate: 1000 },
    });
    work(5000, 0);
    expect(await read()).toMatchObject({
      statsAvailable: true,
      cpu: { percent: 0 },
    });
    expect(asked()).toEqual(["one", "one"]);
  });

  it("is right from a Docker that always takes two samples", async () => {
    oneShotKnown = false;
    expect(await read()).toMatchObject({ cpu: { percent: 100 } });
    work(4000, 3.5);
    // Over the whole five seconds, not over Docker's last one alone
    expect(await read()).toMatchObject({
      statsAvailable: true,
      cpu: { percent: 300 },
      network: { rxRate: 1000 },
    });
  });

  it("is no reading, not a zero, when Docker gave a single sample", async () => {
    docker = (path) => {
      const { precpu_stats: _first, ...rest } = answer(path) as {
        precpu_stats: object;
      };
      return rest;
    };
    expect(await read()).toEqual({
      statsError: "Its figures have not been read yet.",
    });
    work(5000, 2);
    expect(await read()).toMatchObject({
      statsAvailable: true,
      cpu: { percent: 200 },
    });
    expect(asked()).toEqual(["two", "one"]);
  });
});

describe("the kept sample", () => {
  it("is of one container alone", async () => {
    await read();
    await read(OTHER);
    expect(asked()).toEqual(["two", "two"]);
  });

  it("is forgotten when the container is gone from the list", async () => {
    await read();
    await read(OTHER);
    reader.keepOnly(new Set([OTHER]));
    asked();
    work(5000, 1);
    await read(OTHER);
    await read();
    expect(asked()).toEqual(["one", "two"]);
  });

  it("is dropped when the counters began again, and both taken at once", async () => {
    await read();
    work(5000, 1);
    machine.busy = 10;
    asked();
    expect(await read()).toMatchObject({
      statsAvailable: true,
      cpu: { percent: 100 },
      network: { rxRate: null },
    });
    expect(asked()).toEqual(["one", "two"]);
  });

  it("is dropped after two minutes", async () => {
    await read();
    work(120_000, 1);
    await read();
    work(120_001, 1);
    await read();
    expect(asked()).toEqual(["two", "one", "two"]);
  });

  it("outlives a call that failed", async () => {
    await read();
    work(5000, 1);
    docker = () => {
      throw new DockerTimeoutError(8000);
    };
    expect(await read()).toEqual({
      statsError: "Docker did not answer in time.",
    });
    docker = answer;
    work(5000, 3);
    expect(await read()).toMatchObject({ cpu: { percent: 200 } });
    expect(asked()).toEqual(["two", "one", "one"]);
  });

  it("is dropped when Docker had nothing to measure", async () => {
    await read();
    docker = () => ({ name: "/notes", cpu_stats: {}, memory_stats: {} });
    expect(await read()).toEqual({
      statsError: "Docker gave no figures for it.",
    });
    docker = answer;
    await read();
    expect(asked()).toEqual(["two", "one", "two"]);
  });
});

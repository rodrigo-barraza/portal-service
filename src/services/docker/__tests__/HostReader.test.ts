import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  HostReader,
  busyPercent,
  parseCpuTimes,
  parseLoadAverage,
  parseMemoryInfo,
  parseUptime,
} from "../HostReader.ts";

// Taken from a running machine (32 cores), cut to the lines that matter.
const MEMINFO = `MemTotal:       65842312 kB
MemFree:          689052 kB
MemAvailable:    9427732 kB
Buffers:         1319824 kB
Cached:          5015388 kB
SwapCached:          196 kB
Active(anon):   49303180 kB
SwapTotal:       8388608 kB
SwapFree:              0 kB
HugePages_Total:       0
Hugepagesize:       2048 kB
`;
const LOADAVG = "72.18 78.89 83.71 23/3734 416979\n";
const UPTIME = "13515.24 198971.54\n";
const STAT = `cpu  7448807 6818906 7198315 19897154 954143 0 956356 0 0 0
cpu0 116053 117729 341237 559681 42958 0 400406 0 0 0
cpu1 185446 178934 237011 637543 45864 0 111734 0 0 0
intr 1234 0 0
ctxt 987654
btime 1792000000
`;
// 2000 ticks later, of which 1400 idle and 100 waiting for a disk.
const LATER_STAT = STAT.replace(
  "cpu  7448807 6818906 7198315 19897154 954143 0 956356",
  "cpu  7449107 6818906 7198515 19898554 954243 0 956356",
);

describe("/proc parsers", () => {
  it("counts memory in use as what programs cannot get", () => {
    const { memory, swap } = parseMemoryInfo(MEMINFO);
    expect(memory).toEqual({
      total: 65842312 * 1024,
      available: 9427732 * 1024,
      used: (65842312 - 9427732) * 1024,
      percent: 85.68,
    });
    expect(swap).toEqual({
      total: 8388608 * 1024,
      free: 0,
      used: 8388608 * 1024,
      percent: 100,
    });
  });

  it("says null, not zero, for a machine without swap or without a reading", () => {
    const noSwap = MEMINFO.replace(/SwapTotal: +\d+/, "SwapTotal:  0");
    expect(parseMemoryInfo(noSwap).swap).toBeNull();
    expect(parseMemoryInfo(noSwap).memory).not.toBeNull();
    expect(parseMemoryInfo("")).toEqual({ memory: null, swap: null });
    expect(parseLoadAverage("")).toBeNull();
    expect(parseUptime("")).toBeNull();
    expect(parseCpuTimes("")).toBeNull();
  });

  it("reads load, uptime and the processor's times", () => {
    expect(parseLoadAverage(LOADAVG)).toEqual([72.18, 78.89, 83.71]);
    expect(parseUptime(UPTIME)).toBe(13515);
    expect(parseCpuTimes(STAT)).toEqual({
      cores: 2,
      total: 7448807 + 6818906 + 7198315 + 19897154 + 954143 + 956356,
      busy: 7448807 + 6818906 + 7198315 + 956356,
    });
  });

  it("takes the busy share of all cores between two samples", () => {
    const first = parseCpuTimes(STAT);
    const second = parseCpuTimes(LATER_STAT);
    expect(busyPercent(first, second)).toBe(25);
    expect(busyPercent(null, second)).toBeNull();
    expect(busyPercent(second, second)).toBeNull();
  });
});

describe("HostReader", () => {
  let folder: string;

  beforeEach(async () => {
    folder = await mkdtemp(path.join(os.tmpdir(), "host-reader-"));
    vi.useFakeTimers({ toFake: ["Date"] });
  });

  afterEach(async () => {
    vi.useRealTimers();
    await rm(folder, { recursive: true });
  });

  const writeProc = (files: Record<string, string>) =>
    Promise.all(
      Object.entries(files).map(([name, text]) =>
        writeFile(path.join(folder, name), text),
      ),
    );

  it("has no processor share until the second sample", async () => {
    await writeProc({
      meminfo: MEMINFO,
      loadavg: LOADAVG,
      stat: STAT,
      uptime: UPTIME,
    });
    const reader = new HostReader(folder);
    const first = await reader.read(5_000);
    expect(first).toMatchObject({
      cores: 2,
      cpuPercent: null,
      load: [72.18, 78.89, 83.71],
      uptimeSeconds: 13515,
      swap: { percent: 100 },
    });
    expect(first.volume?.total).toBeGreaterThan(0);

    await writeProc({ stat: LATER_STAT });
    // Still young enough: the same sample, not a share over a few ticks.
    expect(await reader.read(5_000)).toBe(first);
    vi.setSystemTime(Date.now() + 6_000);
    expect((await reader.read(5_000)).cpuPercent).toBe(25);
  });

  it("answers with nulls where there is no /proc", async () => {
    const figures = await new HostReader(path.join(folder, "none")).read(0);
    expect(figures).toMatchObject({
      cores: null,
      cpuPercent: null,
      memory: null,
      swap: null,
      load: null,
      uptimeSeconds: null,
    });
  });
});

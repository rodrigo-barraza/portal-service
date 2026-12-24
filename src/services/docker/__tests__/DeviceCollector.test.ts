// ── A round against the pace of Docker 24.0.2 ──
// Its collector sleeps until somebody asks, samples every container that is
// being asked for, one after the other, and sleeps a second
// (daemon/stats/collector.go). A call for one sample ends with the first
// pass that reaches it, any other with the second.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DeviceEntry } from "../../../types.ts";

const docker = vi.hoisted(() => ({
  get: vi.fn<(path: string) => Promise<unknown>>(),
}));
vi.mock("../../../wrappers/DockerClient.ts", () => ({
  DockerClient: {
    dockerGetJson: (_device: unknown, path: string) => docker.get(path),
  },
}));

const { DeviceCollector } = await import("../DeviceCollector.ts");

const SAMPLE_MS = 20;
const NAS: DeviceEntry = {
  name: "Synology NAS",
  dockerApi: "unix:///docker.sock",
} as DeviceEntry;
const running = Array.from({ length: 54 }, (_, index) => ({
  Id: String(index).padStart(64, "0"),
  Names: [`/app-${index}`],
  State: "running",
  Status: "Up 2 days",
}));

const sleep = (ms: number) =>
  new Promise<void>((resolve) => void setTimeout(resolve, ms));

function dockerWithCollector() {
  const asked = new Map<string, () => void>();
  const work = { passes: 0, samples: 0 };
  let wake: (() => void) | null = null;

  const collect = async () => {
    for (;;) {
      if (asked.size === 0) {
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
      work.passes++;
      for (const id of [...asked.keys()]) {
        await sleep(SAMPLE_MS);
        work.samples++;
        asked.get(id)?.();
      }
      await sleep(1000);
    }
  };
  void collect();

  const frame = () => ({
    cpu_usage: { total_usage: Date.now() * 1e6 },
    system_cpu_usage: Date.now() * 8e6,
    online_cpus: 8,
  });
  const stats = (id: string, oneShot: boolean) =>
    new Promise((resolve) => {
      let first: object | undefined;
      asked.set(id, () => {
        if (!oneShot && !first) {
          first = frame();
          return;
        }
        asked.delete(id);
        resolve({ cpu_stats: frame(), precpu_stats: first });
      });
      wake?.();
      wake = null;
    });

  docker.get.mockImplementation(async (path) => {
    if (path.startsWith("/containers/json")) return running;
    if (!path.includes("/stats?")) return { State: {} };
    return stats(path.split("/")[2], path.includes("one-shot=true"));
  });
  return work;
}

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe("a round of the NAS's 54 containers", () => {
  it("fits in the five seconds between two, with one sample of each", async () => {
    const work = dockerWithCollector();
    const collector = new DeviceCollector("synology");
    const round = async () => {
      const startedAt = Date.now();
      Object.assign(work, { passes: 0, samples: 0 });
      const collected = collector.collect(NAS, async () => null);
      let done = false;
      void collected.finally(() => {
        done = true;
      });
      while (!done) await vi.advanceTimersByTimeAsync(10);
      return { containers: await collected, took: Date.now() - startedAt };
    };

    const first = await round();
    expect(first.containers).toHaveLength(54);
    expect(first.containers![0].cpu.percent).toBe(100);
    expect(work.samples).toBe(108);

    await vi.advanceTimersByTimeAsync(5000);
    const next = await round();
    expect(next.containers).toHaveLength(54);
    expect(next.containers![0].cpu.percent).toBe(100);
    expect(work.samples).toBe(54);
    expect(work.passes).toBeLessThanOrEqual(3);
    expect(next.took).toBeLessThan(5000);
  });
});

// ─── The Machine Itself ─────────────────────────────────────
// Memory, swap, load, processor and disk of the machine this service
// runs on. /proc/meminfo, loadavg, stat and uptime are the kernel's own
// and show the host's figures inside a container too; "/" is on the
// volume that holds Docker's storage.

import { readFile, statfs } from "node:fs/promises";
import type { CapacityReading, HostFigures, SwapReading } from "../../types.ts";
import { percentOf } from "../../utils/percent.ts";

const KIBIBYTE = 1024;
/** Closer samples share one reading: a tiny interval gives a jumpy share. */
const MINIMUM_SAMPLE_GAP_MS = 2_000;

export interface CpuTimes {
  cores: number;
  busy: number;
  total: number;
}

/** used = total - MemAvailable: what programs cannot get, not what is merely cached. */
export function parseMemoryInfo(text: string): {
  memory: CapacityReading | null;
  swap: SwapReading | null;
} {
  const bytes = new Map<string, number>();
  for (const match of text.matchAll(/^([^:\n]+):\s+(\d+) kB$/gm)) {
    bytes.set(match[1], Number(match[2]) * KIBIBYTE);
  }

  const total = bytes.get("MemTotal");
  const available = bytes.get("MemAvailable");
  const swapTotal = bytes.get("SwapTotal");
  const swapFree = bytes.get("SwapFree");
  return {
    memory:
      total && available !== undefined
        ? {
            total,
            used: total - available,
            available,
            percent: percentOf(total - available, total),
          }
        : null,
    swap:
      swapTotal && swapFree !== undefined
        ? {
            total: swapTotal,
            used: swapTotal - swapFree,
            free: swapFree,
            percent: percentOf(swapTotal - swapFree, swapTotal),
          }
        : null,
  };
}

export function parseLoadAverage(
  text: string,
): [number, number, number] | null {
  const match = text.match(/^([\d.]+) ([\d.]+) ([\d.]+) /);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

export function parseUptime(text: string): number | null {
  const match = text.match(/^([\d.]+)/);
  return match ? Math.floor(Number(match[1])) : null;
}

/** The sum over all cores. Waiting for a disk counts as idle, as in `top`. */
export function parseCpuTimes(text: string): CpuTimes | null {
  const totals = text.match(/^cpu +(.+)$/m);
  const cores = text.match(/^cpu\d+ /gm)?.length ?? 0;
  if (!totals || cores === 0) return null;
  // user nice system idle iowait irq softirq steal; the guest columns
  // after them are already inside user and nice.
  const columns = totals[1].trim().split(/\s+/).slice(0, 8).map(Number);
  if (columns.length < 4 || columns.some(Number.isNaN)) return null;
  const total = columns.reduce((sum, ticks) => sum + ticks, 0);
  return { cores, total, busy: total - columns[3] - (columns[4] ?? 0) };
}

export function busyPercent(
  previous: CpuTimes | null,
  current: CpuTimes | null,
): number | null {
  if (!previous || !current) return null;
  const elapsed = current.total - previous.total;
  const busy = current.busy - previous.busy;
  // Per-core counters can step back a tick when a core sleeps.
  return elapsed > 0
    ? Math.min(100, Math.max(0, percentOf(busy, elapsed)))
    : null;
}

function readText(path: string): Promise<string> {
  // A missing file is "no reading" for the figures it holds.
  return readFile(path, "utf8").catch(() => "");
}

/** The volume that holds `path`; null when it cannot be read. */
export async function readVolume(
  path: string,
): Promise<CapacityReading | null> {
  try {
    const stats = await statfs(path);
    const total = stats.blocks * stats.bsize;
    if (total <= 0) return null;
    const used = (stats.blocks - stats.bfree) * stats.bsize;
    const available = stats.bavail * stats.bsize;
    // As `df` counts: full when nothing more can be written, which on some
    // file systems is 5 % before `used` reaches `total`.
    const percent = percentOf(used, used + available);
    return { total, used, available, percent };
  } catch {
    return null;
  }
}

export class HostReader {
  private previousCpu: CpuTimes | null = null;
  private latest: { figures: HostFigures; at: number } | null = null;
  private inflight: Promise<HostFigures> | null = null;
  private readonly procPath: string;

  public constructor(procPath: string = "/proc") {
    this.procPath = procPath;
  }

  /** The last sample, however old; null before the first. */
  public get last(): HostFigures | null {
    return this.latest?.figures ?? null;
  }

  /** The last sample while it is younger than `maximumAgeMs`, else a new one. */
  public read(maximumAgeMs: number): Promise<HostFigures> {
    const limit = Math.max(maximumAgeMs, MINIMUM_SAMPLE_GAP_MS);
    if (this.latest && Date.now() - this.latest.at < limit) {
      return Promise.resolve(this.latest.figures);
    }
    this.inflight ??= this.sample().finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  private async sample(): Promise<HostFigures> {
    const [memoryText, loadText, cpuText, uptimeText, volume] =
      await Promise.all([
        readText(`${this.procPath}/meminfo`),
        readText(`${this.procPath}/loadavg`),
        readText(`${this.procPath}/stat`),
        readText(`${this.procPath}/uptime`),
        readVolume("/"),
      ]);
    const cpu = parseCpuTimes(cpuText);
    const at = Date.now();
    const figures: HostFigures = {
      cores: cpu?.cores ?? null,
      cpuPercent: busyPercent(this.previousCpu, cpu),
      load: parseLoadAverage(loadText),
      uptimeSeconds: parseUptime(uptimeText),
      ...parseMemoryInfo(memoryText),
      volume,
      sampledAt: new Date(at).toISOString(),
    };
    this.previousCpu = cpu;
    this.latest = { figures, at };
    return figures;
  }
}

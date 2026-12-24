// ─── Container Lifecycle ────────────────────────────────────
// When a container started or ended, how, and what Docker does next.
// Only an inspect says so; it is asked again when the list shows a
// change, and otherwise every few minutes, so a steady fleet costs none.

import type { ContainerLifecycle } from "../../types.ts";

const REFRESH_AFTER_MS = 5 * 60_000;

/** Durations are nanoseconds, and 0 stands for Docker's default. */
export interface HealthCheckConfig {
  Test?: string[] | null;
  Interval?: number;
  Timeout?: number;
  StartPeriod?: number;
  Retries?: number;
}

export interface ContainerInspect {
  Id: string;
  /** The id of the image it was made from. */
  Image?: string;
  Name?: string;
  RestartCount?: number;
  State?: {
    Status?: string;
    Running?: boolean;
    Paused?: boolean;
    Restarting?: boolean;
    OOMKilled?: boolean;
    ExitCode?: number;
    StartedAt?: string;
    FinishedAt?: string;
    Health?: { Status?: string } | null;
  };
  Config?: { Tty?: boolean; Healthcheck?: HealthCheckConfig | null };
  HostConfig?: { RestartPolicy?: { Name?: string } } & Record<string, unknown>;
}

interface CachedLifecycle {
  key: string;
  readAt: number;
  lifecycle: ContainerLifecycle;
}

/** Docker writes year 1 for "never". */
function timestamp(value: string | undefined): string | null {
  return value && !value.startsWith("0001-") ? value : null;
}

export function parseLifecycle(inspect: ContainerInspect): ContainerLifecycle {
  const state = inspect.State ?? {};
  const finishedAt = timestamp(state.FinishedAt);
  // Between two restarts Docker still calls it running.
  const ended =
    state.Restarting === true || (!state.Running && finishedAt !== null);
  const health = state.Health?.Status;
  return {
    startedAt: timestamp(state.StartedAt),
    finishedAt,
    exitCode: ended ? (state.ExitCode ?? null) : null,
    oomKilled: state.OOMKilled === true,
    restartCount: inspect.RestartCount ?? 0,
    restartPolicy: inspect.HostConfig?.RestartPolicy?.Name || "no",
    health:
      health === "healthy" || health === "unhealthy" || health === "starting"
        ? health
        : null,
  };
}

/**
 * A list status without its running clock: "Up 2 days (healthy)" and "Up 3
 * days (healthy)" are one class.
 */
export function statusClass(status: string): string {
  return status.replace(/^Up .*?(?= \(|$)/, "Up").replace(/\) .* ago$/, ")");
}

/**
 * Restarting, or up for less than a minute: the next look may find another
 * start or one restart more behind the same words, so it is not kept.
 */
export function isUnsettled(state: string, status: string): boolean {
  return (
    state === "restarting" || /^Up (?:Less than|\d+ seconds?)/.test(status)
  );
}

function keyOf(entry: Record<string, unknown>): string {
  return `${entry.State}|${statusClass(String(entry.Status ?? ""))}`;
}

export class LifecycleCache {
  private readonly entries = new Map<string, CachedLifecycle>();

  /** What is known of a listed container in the state it is listed in. */
  public peek(entry: Record<string, unknown>): ContainerLifecycle | null {
    const cached = this.entries.get(String(entry.Id));
    return cached?.key === keyOf(entry) ? cached.lifecycle : null;
  }

  /** Whether the container changed, may have, or was inspected long ago. */
  public isDue(entry: Record<string, unknown>): boolean {
    const cached = this.entries.get(String(entry.Id));
    return (
      cached?.key !== keyOf(entry) ||
      isUnsettled(String(entry.State ?? ""), String(entry.Status ?? "")) ||
      Date.now() - cached.readAt >= REFRESH_AFTER_MS
    );
  }

  /** Inspect again. On failure the last answer stands until the next try. */
  public async refresh(
    entry: Record<string, unknown>,
    inspect: () => Promise<ContainerInspect>,
  ): Promise<void> {
    try {
      const lifecycle = parseLifecycle(await inspect());
      this.entries.set(String(entry.Id), {
        key: keyOf(entry),
        readAt: Date.now(),
        lifecycle,
      });
    } catch {
      // Still due, so the next list asks again.
    }
  }

  /** Forget containers that are gone. */
  public keepOnly(ids: Set<string>): void {
    for (const id of this.entries.keys()) {
      if (!ids.has(id)) this.entries.delete(id);
    }
  }
}

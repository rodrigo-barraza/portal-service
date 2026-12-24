// ─── Is the Replacement Any Good ────────────────────────────
// Until a rollback's replacement has proved itself the original is kept.
// It has to stay up for a while, and where it has a health check, to pass
// it once: a program that starts and serves nothing looks well until then.

import { setTimeout as delay } from "node:timers/promises";
import { HttpError } from "@rodrigo-barraza/utilities-library/service";
import { minutes, seconds } from "@rodrigo-barraza/utilities-library";
import type { DeviceEntry } from "../../types.ts";
import { describeDockerError } from "../../wrappers/DockerErrors.ts";
import type {
  ContainerInspect,
  HealthCheckConfig,
} from "./ContainerLifecycle.ts";
import { inspectContainer } from "./ContainerRunning.ts";

export interface RollbackTiming {
  /** How long the replacement must keep running. */
  watchMs: number;
  pollMs: number;
  /** The longest its first good health check is waited for. */
  healthLimitMs: number;
}

export const DEFAULT_TIMING: RollbackTiming = {
  watchMs: seconds(10),
  pollMs: seconds(1),
  healthLimitMs: minutes(3),
};

const NANOSECONDS_PER_MILLISECOND = 1_000_000;
const MISSED_LOOKS = 3;

/**
 * When Docker would have called the container unhealthy at the latest; null
 * without a health check. Its first check comes one interval after the start.
 */
export function healthWaitMs(
  check: HealthCheckConfig | null | undefined,
): number | null {
  const kind = check?.Test?.[0];
  if (kind !== "CMD" && kind !== "CMD-SHELL") return null;
  const milliseconds = (value: number | undefined, byDefault: number) =>
    value ? value / NANOSECONDS_PER_MILLISECOND : byDefault;
  return (
    milliseconds(check?.StartPeriod, 0) +
    (milliseconds(check?.Interval, seconds(30)) +
      milliseconds(check?.Timeout, seconds(30))) *
      (check?.Retries || 3)
  );
}

function refuseWhenFailed({ State, RestartCount = 0 }: ContainerInspect): void {
  if (!State?.Running || State.Restarting || RestartCount > 0) {
    throw new HttpError(
      `The previous version did not keep running (exit code ${State?.ExitCode ?? "unknown"}).`,
      502,
    );
  }
  if (State.Health?.Status === "unhealthy") {
    throw new HttpError("The previous version is unhealthy.", 502);
  }
}

/** Throw as soon as the replacement fails, or when it takes too long to be healthy. */
export async function watchReplacement(
  device: DeviceEntry,
  containerId: string,
  { watchMs, pollMs, healthLimitMs }: RollbackTiming,
): Promise<void> {
  const startedAt = Date.now();
  let missed = 0;
  for (;;) {
    await delay(pollMs);
    const elapsedMs = Date.now() - startedAt;
    let reason = "";
    const inspect = await inspectContainer(device, containerId).catch(
      (error: unknown) => {
        reason = describeDockerError(error);
        return null;
      },
    );
    missed = inspect ? 0 : missed + 1;
    if (!inspect) {
      if (missed < MISSED_LOOKS || elapsedMs < watchMs) continue;
      throw new HttpError(
        `The replacement could not be checked: ${reason}`,
        502,
      );
    }

    refuseWhenFailed(inspect);
    if (elapsedMs < watchMs) continue;
    const healthMs = healthWaitMs(inspect.Config?.Healthcheck);
    if (healthMs === null || inspect.State?.Health?.Status === "healthy") {
      return;
    }
    const limitMs = Math.min(healthMs, healthLimitMs);
    if (elapsedMs >= limitMs) {
      throw new HttpError(
        `The previous version did not pass its health check within ${Math.round(limitMs / 1000)} seconds.`,
        502,
      );
    }
  }
}

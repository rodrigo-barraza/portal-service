// ─── Probe Limiter ──────────────────────────────────────────
// Every health probe — services and infrastructure alike — takes one of a
// fixed number of slots, so a round never lands on the NAS all at once.
// The caller starts its clock inside the task: the wait for a slot is
// neither part of a probe's deadline nor of its response time.

import { withTimeout } from "@rodrigo-barraza/utilities-library";
import { HEALTH_CHECK_CONCURRENCY } from "../../config.ts";
import { createLimiter } from "../../utils/limiter.ts";

export const runProbe = createLimiter(HEALTH_CHECK_CONCURRENCY);

/**
 * A probe through a client that may not stop when it is told to. The caller
 * hears by the deadline either way. The slot is given back only when the
 * work has ended, so whatever still runs stays counted.
 */
export function runProbeWithin<T>(
  deadlineMs: number,
  task: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    void runProbe(async () => {
      const work = task(AbortSignal.timeout(deadlineMs));
      withTimeout(work, deadlineMs, "Timeout").then(resolve, reject);
      await work.catch(() => {});
    });
  });
}

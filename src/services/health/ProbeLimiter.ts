// ─── Probe Limiter ──────────────────────────────────────────
// Every health probe — services and infrastructure alike — takes one of a
// fixed number of slots, so a round never lands on the NAS all at once.
// The caller starts its clock inside the task: the wait for a slot is
// neither part of a probe's deadline nor of its response time.

import { HEALTH_CHECK_CONCURRENCY } from "../../config.ts";

export type Limiter = <T>(task: () => Promise<T>) => Promise<T>;

export function createLimiter(limit: number): Limiter {
  const waiting: Array<() => void> = [];
  let active = 0;

  return async function run<T>(task: () => Promise<T>): Promise<T> {
    if (active >= limit) {
      await new Promise<void>((resolve) => waiting.push(resolve));
    } else {
      active++;
    }
    try {
      return await task();
    } finally {
      // A finished task hands its slot straight to the next one waiting,
      // so nothing arriving in between can push past the limit.
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
}

export const runProbe = createLimiter(HEALTH_CHECK_CONCURRENCY);

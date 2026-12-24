// ─── Concurrency Limiter ────────────────────────────────────
// Runs at most `limit` tasks at once; the rest wait their turn in order,
// an urgent one ahead of the others. A task's own timeout starts when it
// runs, not while it waits.

export type Limiter = <T>(
  task: () => Promise<T>,
  options?: { urgent?: boolean },
) => Promise<T>;

export function createLimiter(limit: number): Limiter {
  let running = 0;
  const waiting: Array<() => void> = [];

  return async function run<T>(
    task: () => Promise<T>,
    { urgent = false }: { urgent?: boolean } = {},
  ): Promise<T> {
    if (running < limit) {
      running++;
    } else {
      // The task that ends hands its slot over, so `running` stays as it is.
      await new Promise<void>((resolve) => {
        if (urgent) waiting.unshift(resolve);
        else waiting.push(resolve);
      });
    }
    try {
      return await task();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else running--;
    }
  };
}

// ─── A Reading Taken in the Background ──────────────────────
// Docker can take seconds, or not answer at all, so nobody who asks for a
// figure waits for it: the last answer is served with its age, and a new
// one is taken beside it. There are two moments with nothing true to show:
// before the first answer, and after something was changed on purpose. Then
// a request waits, for a moment and no longer.

import { withTimeoutFallback } from "@rodrigo-barraza/utilities-library";

/** Below the two seconds that the callers of a container list give it. */
const SHORT_WAIT_MS = 1_500;

/** Wait for `work`, but never longer than `milliseconds`. */
export async function waitAtMost(
  work: Promise<unknown>,
  milliseconds: number = SHORT_WAIT_MS,
): Promise<void> {
  await withTimeoutFallback(work, milliseconds);
}

export class BackgroundReading<T> {
  /** The last good answer. What it means is only settled once `readAt` is set. */
  public value: T | null = null;
  /** When that answer was asked for; 0 before the first. */
  public readAt = 0;
  /** Why the last try failed; null after a good one. */
  public error: unknown = null;
  /** When the last try that has ended began, good or bad. */
  private triedAt = 0;
  /** Counts the changes; a try belongs to the change it was begun after. */
  private change = 0;
  private triedChange = -1;
  private readChange = -1;
  private running: { change: number; done: Promise<void> } | null = null;
  private readonly firstOutcome = Promise.withResolvers<void>();

  /** What was read before this moment no longer tells the truth. */
  public expire(): void {
    this.change++;
  }

  /** No try has ended yet that could show the present state. */
  public get isUnanswered(): boolean {
    return this.triedChange < this.change;
  }

  /** The answer held is from before the last change. */
  public get isOutdated(): boolean {
    return this.readChange < this.change;
  }

  /** Resolves when the first try has ended, whoever starts it. */
  public get answeredOnce(): Promise<void> {
    return this.firstOutcome.promise;
  }

  public isDue(refreshAfterMs: number, retryAfterMs: number): boolean {
    const waitMs = this.error === null ? refreshAfterMs : retryAfterMs;
    return this.isUnanswered || Date.now() - this.triedAt >= waitMs;
  }

  /**
   * Take a new answer, shared by everyone who asks meanwhile. One that was
   * begun before the last change cannot show it, so it is not shared past
   * it. Never rejects: the outcome is in `value` and `error`.
   */
  public async refresh(take: () => Promise<T>): Promise<void> {
    while (this.running && this.running.change < this.change) {
      await this.running.done;
    }
    this.running ??= this.begin(take);
    await this.running.done;
  }

  private begin(take: () => Promise<T>) {
    const startedAt = Date.now();
    const { change } = this;
    const done = (async () => {
      try {
        this.value = await take();
        this.readAt = startedAt;
        this.readChange = change;
        this.error = null;
      } catch (error: unknown) {
        this.error = error;
      }
      this.triedAt = startedAt;
      this.triedChange = change;
      this.running = null;
      this.firstOutcome.resolve();
    })();
    return { change, done };
  }
}

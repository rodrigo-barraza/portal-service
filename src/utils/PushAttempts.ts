// ─── Push Attempts ──────────────────────────────────────────
// What was asked of a repository at which push, so one that keeps failing
// waits an hour and leaves the hour's calls to the others.

import { MILLISECONDS_PER_HOUR } from "@rodrigo-barraza/utilities-library";

export class PushAttempts {
  private readonly attempts = new Map<
    string,
    { pushedAt: string | null; atMs: number }
  >();

  public note(slug: string, pushedAt: string | null): void {
    this.attempts.set(slug, { pushedAt, atMs: Date.now() });
  }

  public isTooSoon(slug: string, pushedAt: string | null): boolean {
    const attempt = this.attempts.get(slug);
    return (
      attempt !== undefined &&
      attempt.pushedAt === pushedAt &&
      Date.now() - attempt.atMs < MILLISECONDS_PER_HOUR
    );
  }

  public clear(): void {
    this.attempts.clear();
  }
}

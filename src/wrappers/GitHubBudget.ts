// ─── GitHub Budget ──────────────────────────────────────────
// Without a token GitHub answers 60 calls an hour, shared by everything
// behind one address. Every call is counted before it is sent, whatever
// becomes of it, and what the repository lists and languages need is kept
// back from the topology's analysis, which can wait an hour.

import {
  MILLISECONDS_PER_HOUR,
  MILLISECONDS_PER_SECOND,
} from "@rodrigo-barraza/utilities-library";

export type GitHubPurpose = "listing" | "languages" | "analysis";

/** Calls an hour kept for a purpose; languages also get no more than theirs. */
const SHARES = { listing: 10, languages: 30 };

function headerNumber(headers: Headers, name: string): number | null {
  const value = headers.get(name);
  return value === null || value === "" ? null : Number(value);
}

export class GitHubBudget {
  private readonly hourlyCalls: number;
  /** Left of this hour, calls still under way not yet taken off. */
  private remaining: number;
  private underWay = 0;
  private spent: Record<GitHubPurpose, number> = GitHubBudget.nothingSpent();
  /** End of the hour being counted; null while nothing was asked in it. */
  private resetsAtMs: number | null = null;
  /** Whether that end is GitHub's word, which a header of the same hour repeats. */
  private isResetConfirmed = false;
  private pausedUntilMs = 0;

  public constructor(hourlyCalls: number) {
    this.hourlyCalls = hourlyCalls;
    this.remaining = hourlyCalls;
  }

  private static nothingSpent(): Record<GitHubPurpose, number> {
    return { listing: 0, languages: 0, analysis: 0 };
  }

  private startHourIfOver(nowMs: number): void {
    if (this.resetsAtMs === null || nowMs < this.resetsAtMs) return;
    this.remaining = this.hourlyCalls;
    this.spent = GitHubBudget.nothingSpent();
    this.resetsAtMs = null;
    this.isResetConfirmed = false;
  }

  private unspentShare(purpose: keyof typeof SHARES): number {
    return Math.max(0, SHARES[purpose] - this.spent[purpose]);
  }

  /** How many calls may be sent now for a purpose. */
  public allowance(purpose: GitHubPurpose, nowMs = Date.now()): number {
    this.startHourIfOver(nowMs);
    if (nowMs < this.pausedUntilMs) return 0;
    let allowed = this.remaining - this.underWay;
    if (purpose !== "listing") allowed -= this.unspentShare("listing");
    if (purpose === "languages")
      allowed = Math.min(allowed, this.unspentShare("languages"));
    if (purpose === "analysis") allowed -= this.unspentShare("languages");
    return Math.max(0, allowed);
  }

  /** Count a call about to be sent; false when there is none left for it. */
  public take(purpose: GitHubPurpose, nowMs = Date.now()): boolean {
    if (this.allowance(purpose, nowMs) === 0) return false;
    this.resetsAtMs ??= nowMs + MILLISECONDS_PER_HOUR;
    this.underWay++;
    this.spent[purpose]++;
    return true;
  }

  /**
   * A call ended. GitHub's own count wins over ours: it knows of a previous
   * process and of anyone else behind this address. Answers overtake each
   * other, so within one hour its lowest figure is the latest.
   */
  public settle(headers: Headers | null): void {
    this.underWay--;
    const said = headers && headerNumber(headers, "x-ratelimit-remaining");
    const resetsAt = headers && headerNumber(headers, "x-ratelimit-reset");
    if (said === null || !resetsAt) {
      this.remaining--;
      return;
    }
    const saidResetsAtMs = resetsAt * MILLISECONDS_PER_SECOND;
    if (this.isResetConfirmed && saidResetsAtMs === this.resetsAtMs) {
      this.remaining = Math.min(this.remaining, said);
      return;
    }
    // An answer of an hour that is over says nothing of this one
    if (this.isResetConfirmed && saidResetsAtMs < this.resetsAtMs!) return;
    if (this.isResetConfirmed) this.spent = GitHubBudget.nothingSpent();
    this.remaining = said;
    this.resetsAtMs = saidResetsAtMs;
    this.isResetConfirmed = true;
  }

  /** Send nothing until then: GitHub refused for another reason than the hour's count. */
  public pauseUntil(untilMs: number): void {
    this.pausedUntilMs = Math.max(this.pausedUntilMs, untilMs);
  }
}

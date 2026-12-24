import { describe, expect, it } from "vitest";
import { GitHubBudget, type GitHubPurpose } from "../GitHubBudget.ts";

const NOW = Date.parse("2026-12-24T10:00:00Z");
const HOUR = 3_600_000;

function said(remaining: number, resetsAtMs = NOW + HOUR): Headers {
  return new Headers({
    "x-ratelimit-remaining": String(remaining),
    "x-ratelimit-reset": String(resetsAtMs / 1000),
  });
}

function spend(budget: GitHubBudget, purpose: GitHubPurpose, nowMs = NOW) {
  let calls = 0;
  while (budget.take(purpose, nowMs)) {
    budget.settle(null);
    calls++;
  }
  return calls;
}

describe("GitHubBudget", () => {
  it("keeps the lists' and the languages' share from the analysis", () => {
    const budget = new GitHubBudget(60);
    expect(spend(budget, "analysis")).toBe(20);
    expect(spend(budget, "languages")).toBe(30);
    expect(spend(budget, "listing")).toBe(10);
    expect(spend(budget, "listing")).toBe(0);
    expect(spend(budget, "analysis", NOW + HOUR)).toBe(20);
  });

  it("gives the analysis what the others already had of their share", () => {
    const budget = new GitHubBudget(60);
    spend(budget, "languages");
    expect(budget.allowance("languages", NOW)).toBe(0);
    expect(budget.allowance("analysis", NOW)).toBe(20);
  });

  it("counts a call before it is answered", () => {
    const budget = new GitHubBudget(2);
    expect(budget.take("listing", NOW)).toBe(true);
    expect(budget.take("listing", NOW)).toBe(true);
    expect(budget.take("listing", NOW)).toBe(false);
  });

  it("takes GitHub's word over its own count", () => {
    const budget = new GitHubBudget(60);
    budget.take("listing", NOW);
    // Another process behind this address had most of it
    budget.settle(said(3, NOW + HOUR / 2));
    expect(budget.allowance("listing", NOW)).toBe(3);
    expect(budget.allowance("listing", NOW + HOUR / 2)).toBe(60);

    const withToken = new GitHubBudget(60);
    withToken.take("listing", NOW);
    withToken.settle(said(4_999));
    expect(withToken.allowance("analysis", NOW)).toBeGreaterThan(4_000);
  });

  it("is not fooled by answers that overtake each other", () => {
    const budget = new GitHubBudget(60);
    for (let call = 0; call < 3; call++) budget.take("listing", NOW);
    budget.settle(said(57));
    budget.settle(said(59));
    budget.settle(said(58));
    expect(budget.allowance("listing", NOW)).toBe(57);
  });

  it("sends nothing while GitHub asks for a pause", () => {
    const budget = new GitHubBudget(60);
    budget.pauseUntil(NOW + 60_000);
    expect(budget.take("listing", NOW)).toBe(false);
    expect(budget.take("listing", NOW + 60_000)).toBe(true);
  });
});

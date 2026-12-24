// ─── Repository insights on a budget ────────────────────────
// GitHub gives this address 60 calls an hour without a token. What is
// asked for, how often, and what survives when GitHub refuses.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  callsEndingIn,
  collections,
  github,
  HOUR,
  passTime,
  publish,
  push,
  register,
  resetGitHub,
  spendTheHour,
} from "./fakeGitHub.ts";

vi.mock("../../wrappers/MongoWrapper.ts", async () => {
  const { fakeMongoWrapper } = await import("./fakeGitHub.ts");
  return fakeMongoWrapper;
});

const { default: RepositoryInsightsService } =
  await import("../RepositoryInsightsService.ts");
const { GitHubClient } = await import("../../wrappers/GitHubClient.ts");

const languageCalls = () => callsEndingIn("/languages");

/** The refresh an answer leaves running behind it. */
async function backgroundWork() {
  await vi.waitFor(() => new Promise((resolve) => setTimeout(resolve, 30)));
}

function restart() {
  RepositoryInsightsService._resetForTests();
  GitHubClient._resetBudgetForTests();
}

beforeEach(() => {
  resetGitHub();
  restart();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("sizes", () => {
  it("measures every public repository with one call, and leaves private ones out", async () => {
    publish(3);
    register(["Repo-0", "repo-1", "repo-2", "private-repo"]);
    const answered = await RepositoryInsightsService.getAllRepoSizes();
    expect(github.calls).toEqual(["/users/owner/repos"]);
    expect(answered).toMatchObject({
      measured: 3,
      total: 4,
      sizes: { "repo-0": { sizeKB: 10, sizeBytes: 10_240 } },
    });
    expect(answered.sizes["private-repo"]).toBeUndefined();
    expect(Date.parse(answered.fetchedAt!)).not.toBeNaN();

    await RepositoryInsightsService.getAllRepoSizes();
    await RepositoryInsightsService.getListed();
    expect(github.calls).toHaveLength(1);
  });

  it("follows the pages, and asks for a long list less often", async () => {
    register(publish(130));
    const { measured } = await RepositoryInsightsService.getAllRepoSizes();
    expect(measured).toBe(130);
    expect(github.calls).toHaveLength(2);
    passTime(15 * 60_000);
    await RepositoryInsightsService.getAllRepoSizes();
    expect(github.calls).toHaveLength(2);
    passTime(6 * 60_000);
    await RepositoryInsightsService.getAllRepoSizes();
    expect(github.calls).toHaveLength(4);
  });

  it("forgets nothing over a list that was cut off", async () => {
    register(publish(2));
    await RepositoryInsightsService.getAllRepoSizes();

    // More than ten pages of newer ones push repo-1 off the end
    const { "repo-0": first, "repo-1": last } = Object.fromEntries(
      github.repositories,
    );
    github.repositories.clear();
    github.repositories.set("repo-0", { ...first, size: 20 });
    for (let index = 0; index < 1_000; index++)
      github.repositories.set(`other-${index}`, first);
    github.repositories.set("repo-1", last);
    passTime(HOUR);
    const { sizes } = await RepositoryInsightsService.getAllRepoSizes();
    expect(github.calls).toHaveLength(11);
    expect(sizes).toEqual({
      "repo-0": { sizeKB: 20, sizeBytes: 20_480 },
      "repo-1": { sizeKB: 10, sizeBytes: 10_240 },
    });
  });

  it("asks each owner once, however the registry spells it", async () => {
    publish(2);
    register(["repo-0", "repo-1"]);
    const { PROJECTS } = await import("../../config.ts");
    PROJECTS["repo-1"].repo = "https://github.com/Owner/repo-1";
    const { measured } = await RepositoryInsightsService.getAllRepoSizes();
    expect(measured).toBe(2);
    expect(github.calls).toEqual(["/users/owner/repos"]);
  });

  it("keeps the last good answer when GitHub refuses, also after a restart", async () => {
    register(publish(2));
    const good = await RepositoryInsightsService.getAllRepoSizes();

    passTime(HOUR);
    spendTheHour();
    expect(await RepositoryInsightsService.getAllRepoSizes()).toEqual(good);
    // One refusal is enough to stop asking until the quota is back
    passTime(5 * 60_000);
    await RepositoryInsightsService.getAllRepoSizes();
    expect(github.calls).toHaveLength(2);

    restart();
    expect(await RepositoryInsightsService.getAllRepoSizes()).toEqual(good);
  });

  it("says nothing was ever measured rather than a time", async () => {
    register(["repo-0"]);
    spendTheHour();
    expect(await RepositoryInsightsService.getAllRepoSizes()).toEqual({
      sizes: {},
      measured: 0,
      total: 1,
      fetchedAt: null,
    });
  });

  it("drops a repository that is no longer public", async () => {
    register(publish(2));
    await RepositoryInsightsService.getAllRepoSizes();
    github.repositories.delete("repo-1");
    passTime(HOUR);
    const { sizes } = await RepositoryInsightsService.getAllRepoSizes();
    expect(Object.keys(sizes)).toEqual(["repo-0"]);
    expect([...collections.get("portal_repository_insights")!.keys()]).toEqual([
      "owner/repo-0",
    ]);
  });
});

describe("languages", () => {
  it("asks again only for a repository that was pushed to", async () => {
    register(publish(3));
    const first = await RepositoryInsightsService.getAllLanguages();
    expect(first).toMatchObject({ measured: 3, total: 3 });
    expect(first.languages["repo-0"].primary).toBe("TypeScript");
    expect(languageCalls()).toBe(3);

    passTime(2 * HOUR);
    await RepositoryInsightsService.getAllLanguages();
    await backgroundWork();
    expect(languageCalls()).toBe(3);

    push("repo-1");
    passTime(HOUR);
    await RepositoryInsightsService.getAllLanguages();
    await backgroundWork();
    expect(languageCalls()).toBe(4);
  });

  it("spends at most 30 calls an hour, and gets to the rest after", async () => {
    register(publish(40));
    const first = await RepositoryInsightsService.getAllLanguages();
    expect(first).toMatchObject({ measured: 30, total: 40 });
    await RepositoryInsightsService.getAllLanguages();
    await backgroundWork();
    expect(languageCalls()).toBe(30);

    passTime(HOUR + 1000);
    await RepositoryInsightsService.getAllLanguages();
    await backgroundWork();
    expect(languageCalls()).toBe(40);
    const { measured } = await RepositoryInsightsService.getAllLanguages();
    expect(measured).toBe(40);
  });

  it("goes by GitHub's own count after a restart, and leaves the lists their share", async () => {
    register(publish(60));
    await RepositoryInsightsService.getAllLanguages();
    expect(github.used).toBe(31);

    restart();
    await RepositoryInsightsService.getAllLanguages();
    await backgroundWork();
    // One more list, and all but what is kept for the next ones
    expect(github.used).toBe(60 - 9);
    expect(languageCalls()).toBe(49);
  });

  it("keeps the last good answer when a newer one is refused", async () => {
    register(publish(1));
    const good = await RepositoryInsightsService.getAllLanguages();
    push("repo-0");
    passTime(HOUR);
    await RepositoryInsightsService.getAllRepoSizes();
    spendTheHour();
    await RepositoryInsightsService.getAllLanguages();
    await backgroundWork();
    const after = await RepositoryInsightsService.getAllLanguages();
    expect(after.languages).toEqual(good.languages);
  });
});

// ─── The topology on the same budget ────────────────────────
// Up to five calls a repository, out of the 60 an hour that sizes and
// languages need too.

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  callsEndingIn,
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

const { default: CodeAnalysisService } =
  await import("../CodeAnalysisService.ts");
const { default: RepositoryInsightsService } =
  await import("../RepositoryInsightsService.ts");
const { _resetRepositoryFilesForTests } =
  await import("../code-analysis/RepositoryFiles.ts");
const { GitHubClient } = await import("../../wrappers/GitHubClient.ts");

const packageJson = JSON.stringify({
  dependencies: { "@owner/repo-0": "^1.0.0", express: "^5.0.0" },
});

function restart() {
  CodeAnalysisService._resetForTests();
  RepositoryInsightsService._resetForTests();
  _resetRepositoryFilesForTests();
  GitHubClient._resetBudgetForTests();
}

beforeEach(() => {
  resetGitHub();
  restart();
});

afterEach(() => {
  vi.useRealTimers();
});

it("finds what a repository imports and which services its settings name", async () => {
  publish(2, { "package.json": packageJson });
  github.repositories.set("notes-client", {
    size: 5,
    pushed_at: "2026-12-01T00:00:00Z",
    files: {
      "package.json": packageJson,
      "src/config.ts":
        "env.NEXT_PUBLIC_NOTES_SERVICE_URL; env.NOTES_SERVICE_URL; env.OTHER_SERVICE_URL",
    },
  });
  github.repositories.set("notes-service", {
    size: 5,
    pushed_at: "2026-12-01T00:00:00Z",
    files: {},
  });
  register(["repo-0", "notes-client", "notes-service", "private-repo"]);
  const analysis = await CodeAnalysisService.analyze();
  expect(analysis.dependencies["notes-client"]).toEqual({
    imports: [{ target: "repo-0", package: "@owner/repo-0" }],
    apiCalls: [{ target: "notes-service", envVar: "NOTES_SERVICE_URL" }],
  });
  expect(analysis.dependencies["repo-0"].imports).toEqual([]);
  expect(analysis.repoSizes["notes-client"].sizeKB).toBe(5);
  expect(analysis).toMatchObject({
    measured: 3,
    total: 4,
    github: { status: "degraded", tokenConfigured: false },
  });
  // Without a token there is no use in asking for a private one
  expect(github.calls.join()).not.toContain("private-repo");
});

it("leaves sizes and languages their calls, however many repositories there are", async () => {
  register(publish(40, { "package.json": packageJson }));
  const analysis = await CodeAnalysisService.analyze();
  expect(analysis.measured).toBeGreaterThan(0);
  expect(analysis.measured).toBeLessThan(40);
  expect(github.used).toBeLessThanOrEqual(30);

  const { measured } = await RepositoryInsightsService.getAllLanguages();
  expect(measured).toBe(30);
  expect(callsEndingIn("/languages")).toBe(30);
  const sizes = await RepositoryInsightsService.getAllRepoSizes();
  expect(sizes.measured).toBe(40);
  // Nothing was ever refused
  expect(github.used).toBe(github.calls.length);
});

it("asks for both at once without overspending", async () => {
  register(publish(40, { "package.json": packageJson }));
  const [, languages] = await Promise.all([
    CodeAnalysisService.analyze(),
    RepositoryInsightsService.getAllLanguages(),
  ]);
  expect(languages.measured).toBe(30);
  expect(github.used).toBe(github.calls.length);
  expect(github.used).toBeLessThanOrEqual(60);
});

it("gets to every repository over the hours and then reads only what was pushed", async () => {
  register(publish(12, { "package.json": packageJson }));
  let analysis = await CodeAnalysisService.analyze();
  expect(analysis.measured).toBe(4);
  for (let hour = 0; hour < 2; hour++) {
    passTime(HOUR + 1000);
    analysis = await CodeAnalysisService.analyze();
  }
  expect(analysis).toMatchObject({ measured: 12, github: { status: "ok" } });

  restart();
  passTime(HOUR + 1000);
  push("repo-3");
  const before = callsEndingIn("/package.json");
  const after = await CodeAnalysisService.analyze();
  expect(after.dependencies).toEqual(analysis.dependencies);
  expect(callsEndingIn("/package.json")).toBe(before + 1);
});

it("reads a repository once for all the projects that share it", async () => {
  const names = publish(5, { "package.json": packageJson });
  register(names, { "shared-client": "repo-1", "shared-service": "repo-1" });
  const analysis = await CodeAnalysisService.analyze();
  expect(callsEndingIn("/repo-1/contents/package.json")).toBe(1);
  // Four repositories fit the hour, however many projects are in them
  expect(new Set(github.calls).size).toBe(github.calls.length);
  expect(callsEndingIn("/package.json")).toBe(4);
  expect(analysis).toMatchObject({ measured: 6, total: 7 });
  for (const id of ["repo-1", "shared-client", "shared-service"])
    expect(analysis.dependencies[id].imports).toEqual([
      { target: "repo-0", package: "@owner/repo-0" },
    ]);
});

it("never puts a failure over what it knows", async () => {
  register(publish(2, { "package.json": packageJson }));
  const good = await CodeAnalysisService.analyze();
  expect(good.dependencies["repo-1"].imports).toHaveLength(1);

  push("repo-1");
  github.unreachable = (path) => path.includes("/contents/");
  passTime(HOUR + 1000);
  const failed = await CodeAnalysisService.analyze(true);
  expect(failed.dependencies).toEqual(good.dependencies);

  spendTheHour();
  passTime(20 * 60_000);
  const refused = await CodeAnalysisService.analyze(true);
  expect(refused.dependencies).toEqual(good.dependencies);
});

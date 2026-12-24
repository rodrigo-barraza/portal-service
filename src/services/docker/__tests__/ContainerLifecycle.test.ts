import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  LifecycleCache,
  isUnsettled,
  parseLifecycle,
  statusClass,
} from "../ContainerLifecycle.ts";

const NEVER = "0001-01-01T00:00:00Z";
const runningInspect = {
  Id: "abc",
  RestartCount: 2,
  State: {
    Running: true,
    ExitCode: 0,
    StartedAt: "2026-12-21T16:20:01.5Z",
    FinishedAt: "2026-12-21T16:19:04Z",
    Health: { Status: "healthy" },
  },
  HostConfig: { RestartPolicy: { Name: "always" } },
};

describe("parseLifecycle", () => {
  it("has no exit code for a container that runs", () => {
    expect(parseLifecycle(runningInspect)).toEqual({
      startedAt: "2026-12-21T16:20:01.5Z",
      finishedAt: "2026-12-21T16:19:04Z",
      exitCode: null,
      oomKilled: false,
      restartCount: 2,
      restartPolicy: "always",
      health: "healthy",
    });
  });

  it("says how a stopped container ended", () => {
    const State = {
      Running: false,
      ExitCode: 137,
      OOMKilled: true,
      StartedAt: "2026-11-01T00:00:00Z",
      FinishedAt: "2026-11-10T00:00:00Z",
      Health: { Status: "none" },
    };
    expect(parseLifecycle({ Id: "abc", State })).toMatchObject({
      exitCode: 137,
      oomKilled: true,
      restartPolicy: "no",
      health: null,
    });
  });

  it("knows no times or exit code of one that never ran", () => {
    const State = { ExitCode: 0, StartedAt: NEVER, FinishedAt: NEVER };
    expect(parseLifecycle({ Id: "abc", State })).toMatchObject({
      startedAt: null,
      finishedAt: null,
      exitCode: null,
    });
  });

  it("gives the exit code of one between two restarts", () => {
    const State = { ...runningInspect.State, Restarting: true, ExitCode: 1 };
    expect(parseLifecycle({ Id: "abc", State }).exitCode).toBe(1);
  });
});

describe("statusClass", () => {
  it.each([
    ["Up 2 days (healthy)", "Up (healthy)"],
    ["Up About an hour", "Up"],
    ["Up 3 seconds (health: starting)", "Up (health: starting)"],
    ["Exited (137) 6 weeks ago", "Exited (137)"],
    ["Restarting (1) 5 seconds ago", "Restarting (1)"],
    ["Created", "Created"],
  ])("reads %s as %s", (status, expected) => {
    expect(statusClass(status)).toBe(expected);
  });

  it("does not trust the first minute, or a restart loop", () => {
    expect(isUnsettled("running", "Up Less than a second")).toBe(true);
    expect(isUnsettled("running", "Up 42 seconds (healthy)")).toBe(true);
    expect(isUnsettled("restarting", "Restarting (1) 1 second ago")).toBe(true);
    expect(isUnsettled("running", "Up About a minute")).toBe(false);
    expect(isUnsettled("exited", "Exited (0) 3 seconds ago")).toBe(false);
  });
});

describe("LifecycleCache", () => {
  const entry = { Id: "abc", State: "running", Status: "Up 2 days (healthy)" };

  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("needs no second inspect while nothing changes, for five minutes", async () => {
    const cache = new LifecycleCache();
    expect(cache.isDue(entry)).toBe(true);
    await cache.refresh(entry, async () => runningInspect);

    expect(cache.isDue({ ...entry, Status: "Up 3 days (healthy)" })).toBe(
      false,
    );
    expect(cache.peek(entry)?.restartCount).toBe(2);
    vi.advanceTimersByTime(5 * 60_000);
    expect(cache.isDue(entry)).toBe(true);
  });

  it("is due at once, and says nothing old, when the state changes", async () => {
    const cache = new LifecycleCache();
    await cache.refresh(entry, async () => runningInspect);
    for (const changed of [
      { ...entry, State: "exited", Status: "Exited (0) 1 second ago" },
      { ...entry, Status: "Up 2 days (unhealthy)" },
    ]) {
      expect(cache.isDue(changed)).toBe(true);
      expect(cache.peek(changed)).toBeNull();
    }
  });

  it("keeps the last answer when an inspect fails", async () => {
    const cache = new LifecycleCache();
    await cache.refresh(entry, async () => runningInspect);
    await cache.refresh(entry, () => Promise.reject(new Error("timeout")));
    expect(cache.peek(entry)?.health).toBe("healthy");
  });

  it("forgets containers that are gone", async () => {
    const cache = new LifecycleCache();
    await cache.refresh(entry, async () => runningInspect);
    cache.keepOnly(new Set(["other"]));
    expect(cache.peek(entry)).toBeNull();
  });
});

// ─── What the watchdog watches ──────────────────────────────
// The production side of its deps: which registry entries can page at all,
// on which device, and since when they are down.

import { describe, expect, it, vi } from "vitest";
import { initializeRegistry } from "../../config.ts";

const statuses = vi.hoisted(() => ({
  services: [] as unknown[],
  infrastructure: [] as unknown[],
}));
vi.mock("../ServiceRegistryService.ts", () => ({
  default: { list: () => statuses.services },
}));
vi.mock("../InfrastructureRegistryService.ts", () => ({
  default: { list: () => statuses.infrastructure },
}));

const { default: WatchdogService } = await import("../WatchdogService.ts");

function status(id: string, state: string, extra = {}) {
  return {
    id,
    name: id,
    status: state,
    statusReason: null,
    container: null,
    ...extra,
  };
}

const URL = "http://10.9.9.2:80";

initializeRegistry({
  devices: [
    { id: "synology", label: "NAS", type: "NAS", hostname: "10.9.9.2" },
    { id: "desk", label: "Desk", type: "Desktop", hostname: "10.9.9.3" },
  ],
  projects: [
    { id: "a-library", label: "a-library", projectType: "Library" },
    { id: "notes", label: "notes", url: URL },
    { id: "torrents", label: "torrents", url: URL },
    { id: "bot", label: "bot", url: URL, watchdog: "push" },
    { id: "muted", label: "muted", url: URL, watchdog: "off" },
    { id: "new", label: "new", url: URL },
    { id: "shaky", label: "shaky", url: URL },
  ],
  infrastructure: [
    { id: "mongodb", label: "mongodb", type: "database", url: URL },
    {
      id: "studio",
      label: "studio",
      type: "inference",
      url: URL,
      device: "desk",
      watchdog: "off",
    },
  ],
});

describe("the watchdog's targets", () => {
  it("leaves out what is unmonitored, muted or pushes its own heartbeats", () => {
    statuses.services = [
      status("a-library", "unmonitored"),
      status("notes", "healthy"),
      status("torrents", "down", {
        statusReason: "Its container stopped 6 weeks ago (exit code 0)",
        container: { state: "exited", finishedAt: "2026-11-10T04:00:00Z" },
      }),
      status("bot", "healthy"),
      status("muted", "down"),
      status("new", "unknown"),
      status("shaky", "healthy", {
        healthy: true,
        error: "Unconfirmed failure (1/2): Timeout",
      }),
    ];
    statuses.infrastructure = [
      status("mongodb", "down", { statusReason: "It refuses connections" }),
      status("studio", "down"),
    ];

    const targets = WatchdogService.deps.getPullTargets();
    expect(
      targets.map(({ id, healthy, device }) => [id, healthy, device?.name]),
    ).toEqual([
      ["notes", true, "NAS"],
      ["torrents", false, "NAS"],
      ["new", null, "NAS"],
      ["shaky", true, "NAS"],
      ["infra:mongodb", false, "NAS"],
    ]);
    expect(targets[1].downSinceMs).toBe(Date.parse("2026-11-10T04:00:00Z"));
    expect(targets[3].missedCheck).toBe(true);
    expect(targets[4].downSinceMs).toBeNull();
    expect(WatchdogService.deps.getPushTargetIds()).toEqual([
      { id: "bot", name: "bot", device: { id: "synology", name: "NAS" } },
    ]);
  });

  it("does not take Docker's zero date for the start of an outage", () => {
    statuses.services = [
      status("torrents", "down", {
        container: { state: "exited", finishedAt: "0001-01-01T00:00:00Z" },
      }),
    ];
    expect(WatchdogService.deps.getPullTargets()[0].downSinceMs).toBeNull();
  });
});

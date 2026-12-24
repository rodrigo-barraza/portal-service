import { beforeEach, describe, expect, it, vi } from "vitest";

const config = vi.hoisted(() => ({
  PROJECTS: {} as Record<string, { dockerProject: string | null }>,
}));
vi.mock("../../../config.ts", () => config);

import type { DeviceEntry } from "../../../types.ts";
import {
  confirmOwnContainer,
  isOwnContainer,
  ownContainerIds,
  resetOwnContainer,
} from "../SelfContainer.ts";

const OWN = "f2029226282e" + "a".repeat(52);
const OTHER = "0123456789ab" + "b".repeat(52);
const NOTHING = { cgroup: "0::/\n", mountinfo: "", hostname: "nas" };

const local = { dockerApi: "unix:///var/run/docker.sock" } as DeviceEntry;
const remote = { dockerApi: "tcp://192.0.2.1:2375" } as DeviceEntry;

describe("ownContainerIds", () => {
  it("reads the id from a cgroup v1 path", () => {
    const cgroup = `12:memory:/docker/${OWN}\n11:cpu,cpuacct:/docker/${OWN}\n`;
    expect(ownContainerIds({ ...NOTHING, cgroup })).toEqual([OWN]);
  });

  it("reads the id from a systemd scope", () => {
    const cgroup = `0::/system.slice/docker-${OWN}.scope\n`;
    expect(ownContainerIds({ ...NOTHING, cgroup })).toEqual([OWN]);
  });

  it("reads the id from the hostname file Docker mounts", () => {
    const mountinfo = `1375 1360 0:45 /@docker/containers/${OWN}/hostname /etc/hostname rw,relatime - btrfs /dev/md2 rw\n`;
    expect(ownContainerIds({ ...NOTHING, mountinfo })).toEqual([OWN]);
  });

  it("does not take the containers a host sees for its own", () => {
    const mountinfo = `612 28 0:60 / /var/lib/docker/containers/${OTHER}/mounts/shm rw - tmpfs shm rw\n`;
    expect(ownContainerIds({ ...NOTHING, mountinfo })).toEqual([]);
  });

  it("takes a hostname only where it looks like Docker's own", () => {
    expect(ownContainerIds({ ...NOTHING, hostname: OWN.slice(0, 12) })).toEqual(
      [OWN.slice(0, 12)],
    );
    expect(ownContainerIds(NOTHING)).toEqual([]);
  });
});

describe("isOwnContainer", () => {
  beforeEach(() => {
    config.PROJECTS = { "portal-service": { dockerProject: "portal" } };
    resetOwnContainer([]);
  });

  it("goes by the id, whatever the container is called", () => {
    resetOwnContainer([OWN.slice(0, 12)]);
    confirmOwnContainer([
      { id: OTHER, name: "portal" },
      { id: OWN, name: "renamed" },
    ]);
    expect(isOwnContainer({ id: OWN, name: "renamed" }, local)).toBe(true);
    expect(isOwnContainer({ id: OTHER, name: "portal" }, local)).toBe(false);
  });

  it("falls back to the registry's name when no listed container matches", () => {
    resetOwnContainer(["c".repeat(64)]);
    confirmOwnContainer([{ id: OTHER, name: "portal" }]);
    expect(isOwnContainer({ id: OTHER, name: "portal" }, local)).toBe(true);
    expect(isOwnContainer({ id: OTHER, name: "notes" }, local)).toBe(false);
  });

  it("does not mistake a container of the same name on another machine", () => {
    expect(isOwnContainer({ id: OTHER, name: "portal" }, remote)).toBe(false);
  });

  it("knows its usual name while there is no registry", () => {
    config.PROJECTS = {};
    expect(isOwnContainer({ id: OTHER, name: "portal-service" }, local)).toBe(
      true,
    );
  });
});

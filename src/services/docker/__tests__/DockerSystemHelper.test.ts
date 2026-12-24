import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DeviceEntry } from "../../../types.ts";

const volume = vi.hoisted(() => ({ statfs: vi.fn() }));
vi.mock("node:fs/promises", async (original) => ({
  ...(await original<typeof import("node:fs/promises")>()),
  statfs: volume.statfs,
}));

const { DockerClient } = await import("../../../wrappers/DockerClient.ts");
const { DockerSystemHelper } = await import("../DockerSystemHelper.ts");
const { readVolume } = await import("../HostReader.ts");

function device(dockerApi: string): DeviceEntry {
  return { name: "Machine", dockerApi } as DeviceEntry;
}

beforeEach(() => {
  vi.spyOn(DockerClient, "dockerGet").mockResolvedValue("{}");
  // 1,000 blocks, 100 of them free, half of those kept back for root.
  volume.statfs.mockResolvedValue({
    bsize: 4096,
    blocks: 1000,
    bfree: 100,
    bavail: 50,
  });
});

afterEach(() => vi.restoreAllMocks());

describe("readVolume", () => {
  it("counts how full it is as df does, without the blocks kept back", async () => {
    expect(await readVolume("/")).toEqual({
      total: 4_096_000,
      used: 3_686_400,
      available: 204_800,
      percent: 94.74,
    });
  });

  it("has no reading when the volume cannot be read", async () => {
    volume.statfs.mockRejectedValue(new Error("ENOENT"));
    expect(await readVolume("/")).toBeNull();
  });
});

describe("getSystemInfoForDevice", () => {
  it("gives this machine's volume as /stats/host does", async () => {
    const info = await DockerSystemHelper.getSystemInfoForDevice(
      "nas",
      device("unix:///var/run/docker.sock"),
    );
    expect(info.hostDisk).toEqual(await readVolume("/"));
  });

  it("knows no volume of another machine", async () => {
    const info = await DockerSystemHelper.getSystemInfoForDevice(
      "tower",
      device("http://192.0.2.1:2375"),
    );
    expect(info.hostDisk).toBeNull();
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectEntry } from "../../../types.ts";

const hosts = await vi.hoisted(() => import("./FakeDockerHosts.ts"));
const { NAS, countCalls, docker, dockerWith, hangs, isDone, listed, settle } =
  hosts;

vi.mock("../../../config.ts", () => hosts.config);
vi.mock("../../../wrappers/DockerClient.ts", () => hosts.dockerClientModule);

let availability: typeof import("../RollbackAvailability.ts");
let states: typeof import("../DeviceStates.ts");

const projectOn = (device: string, dockerProject: string | null = "notes") =>
  ({ name: "Notes", dockerProject, device }) as ProjectEntry;
const notes = projectOn(NAS);
/** What `/images/notes:previous/json` answers. */
let previous: (() => unknown) | null;
const answers = (path: string) =>
  path.startsWith("/images/")
    ? (previous?.() ?? null)
    : dockerWith([listed("notes")])(path);
const inspections = () => countCalls("/images/");
const statusOf = () => availability.rollbackStatusOf(notes);
const pass = (seconds: number) => vi.setSystemTime(Date.now() + seconds * 1000);
const target = () => states.dockerTargets(NAS)[0];
const available = {
  available: true,
  service: "Notes",
  device: NAS,
  previousImage: expect.objectContaining({ tag: "notes:previous", size: 10 }),
};

beforeEach(async () => {
  vi.useFakeTimers({
    toFake: ["Date", "setTimeout", "clearTimeout"],
    now: Date.UTC(2026, 11, 23, 21),
  });
  vi.resetModules();
  hosts.reset();
  hosts.config.PROJECTS.notes = notes;
  previous = () => ({ Id: "sha-old", Size: 10 });
  docker.answers[NAS] = answers;
  availability = await import("../RollbackAvailability.ts");
  states = await import("../DeviceStates.ts");
});
afterEach(() => void vi.useRealTimers());

describe("what can be rolled back", () => {
  it("is read once for everyone who asks", async () => {
    const both = await Promise.all([statusOf(), statusOf()]);
    expect(both).toEqual([available, available]);
    await expect(statusOf()).resolves.toEqual(available);
    expect(inspections()).toBe(1);
  });

  it("is answered while Docker is silent: after a moment, then at once", async () => {
    previous = () => hangs("");
    const first = statusOf();
    expect(await isDone(first)).toBe(false);
    await vi.advanceTimersByTimeAsync(2000);
    await expect(first).resolves.toEqual({
      available: false,
      reason: "The previous image has not been read yet",
    });
  });

  it("is answered from the last reading while a new one is taken", async () => {
    await statusOf();
    previous = () => hangs("");
    pass(601);
    const request = statusOf();
    expect(await isDone(request)).toBe(true);
    await expect(request).resolves.toEqual(available);
    expect(inspections()).toBe(2);
  });

  it("is read anew after an action", async () => {
    await statusOf();
    previous = null;
    await expect(statusOf()).resolves.toEqual(available);
    availability.expireRollback(target(), "notes");
    await expect(statusOf()).resolves.toEqual({
      available: false,
      reason: "No previous image found",
    });
  });

  it("is read anew once its container runs another image", async () => {
    const { collector } = states.stateOf(target());
    await collector.list(target().device);
    await statusOf();
    availability.refreshRollbacks();
    await settle();
    expect(inspections()).toBe(1);

    docker.answers[NAS] = (path) =>
      path.startsWith("/containers/json")
        ? [{ ...listed("notes"), ImageID: "sha256:deployed" }]
        : answers(path);
    await collector.list(target().device);
    availability.refreshRollbacks();
    await settle();
    expect(inspections()).toBe(2);
  });

  it("is kept up in the background, for a request to find", async () => {
    availability.refreshRollbacks();
    await settle();
    expect(inspections()).toBe(1);
    await expect(statusOf()).resolves.toEqual(available);
    expect(inspections()).toBe(1);
  });

  it("does not pass a failed reading off as no image", async () => {
    previous = () => {
      throw new Error("socket hang up");
    };
    await expect(statusOf()).resolves.toEqual({
      available: false,
      reason: "The previous image could not be read",
    });
    // Asked again after a minute, not by every page
    await statusOf();
    expect(inspections()).toBe(1);
    previous = () => ({ Id: "sha-old", Size: 10 });
    pass(61);
    availability.refreshRollbacks();
    await settle();
    await expect(statusOf()).resolves.toEqual(available);
  });

  it("is nothing for a project without a container or a Docker", async () => {
    await expect(
      availability.rollbackStatusOf(projectOn(NAS, null)),
    ).resolves.toEqual({
      available: false,
      reason: "Not a containerized service",
    });
    await expect(
      availability.rollbackStatusOf(projectOn("raspi")),
    ).resolves.toEqual({
      available: false,
      reason: "No Docker API configured",
    });
    expect(docker.calls).toEqual([]);
  });
});

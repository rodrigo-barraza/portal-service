import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectEntry } from "../../../types.ts";

const hosts = await vi.hoisted(() => import("./FakeDockerHosts.ts"));
const { NAS, countCalls, docker, dockerWith, hangs, listed, settle } = hosts;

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

const NOT_YET = {
  available: false,
  reason: "The previous image has not been read yet",
};
const UNREADABLE = {
  available: false,
  reason: "The previous image could not be read",
};
/** What the timer does, until it is done. */
const readAll = async () => {
  availability.refreshRollbacks();
  await settle();
};

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 11, 23, 21) });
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
  it("is not waited for, and read once for everyone who asks", async () => {
    expect([statusOf(), statusOf()]).toEqual([NOT_YET, NOT_YET]);
    await settle();
    expect(statusOf()).toEqual(available);
    expect(inspections()).toBe(1);
  });

  it("is kept up in the background, for a request to find", async () => {
    await readAll();
    expect(statusOf()).toEqual(available);
    expect(inspections()).toBe(1);
  });

  it("is answered from the last reading while a new one is taken", async () => {
    await readAll();
    previous = () => hangs("");
    pass(601);
    expect(statusOf()).toEqual(available);
    await settle();
    expect(inspections()).toBe(2);
    expect(statusOf()).toEqual(available);
  });

  it("is not offered from before an action, however the new reading goes", async () => {
    await readAll();
    let fail = () => {};
    previous = () =>
      new Promise((_, reject) => (fail = () => reject(new Error("gone"))));
    availability.expireRollback(target(), "notes");
    expect(statusOf()).toEqual(NOT_YET);
    await settle();
    expect(statusOf()).toEqual(NOT_YET);
    fail();
    await settle();
    expect(statusOf()).toEqual(UNREADABLE);

    previous = null;
    pass(61);
    await readAll();
    expect(statusOf()).toEqual({
      available: false,
      reason: "No previous image found",
    });
  });

  it("is read by the action itself, for the page that follows it", async () => {
    await readAll();
    availability.expireRollback(target(), "notes");
    await availability.refreshRollback(target(), "notes");
    expect(statusOf()).toEqual(available);
    expect(inspections()).toBe(2);
    // No project's container
    await availability.refreshRollback(target(), "somebody-elses");
    expect(inspections()).toBe(2);
  });

  it("is read anew once its container runs another image", async () => {
    const { collector } = states.stateOf(target());
    await collector.list(target().device);
    await readAll();
    await readAll();
    expect(inspections()).toBe(1);

    docker.answers[NAS] = (path) =>
      path.startsWith("/containers/json")
        ? [{ ...listed("notes"), ImageID: "sha256:deployed" }]
        : answers(path);
    await collector.list(target().device);
    expect(statusOf()).toEqual(NOT_YET);
    await settle();
    expect(statusOf()).toEqual(available);
    expect(inspections()).toBe(2);
  });

  it("does not pass a failed reading off as no image", async () => {
    previous = () => {
      throw new Error("socket hang up");
    };
    await readAll();
    expect(statusOf()).toEqual(UNREADABLE);
    // Asked again after a minute, not by every page
    await settle();
    expect(inspections()).toBe(1);
    previous = () => ({ Id: "sha-old", Size: 10 });
    pass(61);
    await readAll();
    expect(statusOf()).toEqual(available);
  });

  it("is nothing for a project without a container or a Docker", () => {
    expect(availability.rollbackStatusOf(projectOn(NAS, null))).toEqual({
      available: false,
      reason: "Not a containerized service",
    });
    expect(availability.rollbackStatusOf(projectOn("raspi"))).toEqual({
      available: false,
      reason: "No Docker API configured",
    });
    expect(docker.calls).toEqual([]);
  });
});

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectEntry } from "../../../types.ts";

const hosts = await vi.hoisted(
  () => import("../../../services/docker/__tests__/FakeDockerHosts.ts"),
);
const { AWAY, countCalls, docker, dockerWith, except, listed, settle } = hosts;
const scheduleRecheck = vi.hoisted(() => vi.fn());

vi.mock("../../../config.ts", () => hosts.config);
vi.mock("../../../wrappers/DockerClient.ts", () => hosts.dockerClientModule);
vi.mock("../../../services/ContainerMetricsService.ts", () => ({
  PERSIST_INTERVAL_MS: 30_000,
  default: { persistSnapshot: async () => {} },
}));
vi.mock("../../../services/ServiceRegistryService.ts", () => ({
  default: { scheduleRecheck },
}));

const withImages = (name: string) =>
  except("/images/", () => ({ Id: "sha-old" }), dockerWith([listed(name)]));

let service: typeof import("../../../services/DockerStatsService.ts").default;
let states: typeof import("../../../services/docker/DeviceStates.ts");
let containerChanged: typeof import("../ContainerChange.ts").containerChanged;

beforeEach(async () => {
  vi.resetModules();
  hosts.reset();
  scheduleRecheck.mockClear();
  hosts.config.PROJECTS.notes = {
    name: "Notes",
    dockerProject: "notes",
    device: AWAY,
  } as ProjectEntry;
  docker.answers[AWAY] = withImages("notes");
  docker.answers.replacement = withImages("new-app");
  ({ default: service } =
    await import("../../../services/DockerStatsService.ts"));
  states = await import("../../../services/docker/DeviceStates.ts");
  ({ containerChanged } = await import("../ContainerChange.ts"));
  service._tick();
  await settle();
  docker.calls = [];
});

describe("containerChanged", () => {
  it("reads the list and the previous image anew", async () => {
    await containerChanged(states.dockerTargets(AWAY)[0], "notes");
    expect(countCalls(`${AWAY} /containers/json`)).toBe(1);
    expect(countCalls(`${AWAY} /images/`)).toBe(1);
    expect(scheduleRecheck).toHaveBeenCalledOnce();
  });

  it("keeps what is known of a Docker that took the device's place meanwhile", async () => {
    const [target] = states.dockerTargets(AWAY);
    hosts.moveWorkstation();
    await containerChanged(target, "notes");
    expect(service.getDeviceReadings(AWAY)[0]).toMatchObject({
      reachable: true,
      stale: false,
    });
    await expect(service.getAll(AWAY)).resolves.toMatchObject([
      { name: "new-app" },
    ]);
    // Neither is the former one asked
    expect(docker.calls.filter((call) => call.startsWith(AWAY))).toEqual([]);
  });
});

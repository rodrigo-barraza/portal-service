// ── Two Docker hosts that answer from memory ──
// For what is read of the hosts: the lists, the figures, the disk, the
// images. Load it with `await vi.hoisted(() => import(…))`, so that the
// mocks and the test share it while the service is loaded anew.

import type { DeviceEntry, ProjectEntry } from "../../../types.ts";

export const NAS = "synology";
export const AWAY = "workstation2";
/** The machine that takes Workstation 2's place in the registry. */
export const NEW_ENDPOINT = "tcp://192.0.2.2:2375";
const OLD_ENDPOINT = "tcp://192.0.2.1:2375";

/** Answers a GET of a path; a null is a 404, a throw a call that failed. */
export type Answer = (path: string) => unknown;

const HOST_OF: Record<string, string> = {
  "unix:///docker.sock": NAS,
  [OLD_ENDPOINT]: AWAY,
  [NEW_ENDPOINT]: "replacement",
};

export const docker = {
  answers: {} as Record<string, Answer>,
  calls: [] as string[],
  running: {} as Record<string, number>,
  mostAtOnce: 0,
};

const DEVICES: Record<string, DeviceEntry> = {};
const PROJECTS: Record<string, ProjectEntry> = {};
/** What `vi.mock` puts in the place of config.ts. */
export const config = { DEVICES, PROJECTS };

export const turn = () => new Promise((resolve) => setImmediate(resolve));

async function ask(
  { dockerApi }: { dockerApi: string },
  path: string,
): Promise<unknown> {
  const host = HOST_OF[dockerApi];
  docker.calls.push(`${host} ${path}`);
  // A call may outlast its test, and counts in that one's.
  const { running } = docker;
  running[host] = (running[host] ?? 0) + 1;
  docker.mostAtOnce = Math.max(docker.mostAtOnce, running[host]);
  try {
    for (let count = 0; count < 3; count++) await turn();
    return await docker.answers[host](path);
  } finally {
    running[host]--;
  }
}

/** What `vi.mock` puts in the place of wrappers/DockerClient.ts. */
export const dockerClientModule = {
  DockerClient: {
    dockerGetJson: ask,
    dockerGet: async (device: { dockerApi: string }, path: string) =>
      JSON.stringify(await ask(device, path)),
    dockerRequest: async (
      device: { dockerApi: string },
      _method: string,
      path: string,
    ) => {
      const answer = await ask(device, path);
      return answer === null
        ? { statusCode: 404, body: "" }
        : { statusCode: 200, body: JSON.stringify(answer) };
    },
  },
};

export const idOf = (name: string) =>
  Buffer.from(name).toString("hex").padEnd(64, "0").slice(0, 64);

export const listed = (
  name: string,
  State = "running",
  Status = "Up 2 days",
) => ({
  Id: idOf(name),
  Names: [`/${name}`],
  Image: `${name}:latest`,
  ImageID: `sha256:${name}`,
  State,
  Status,
});

/** The counters of a container that keeps half of one core busy, of eight. */
const processor = (at: number) => {
  const sinceBoot = at - Date.UTC(2026, 11, 1);
  return {
    cpu_usage: { total_usage: sinceBoot * 0.5e6 },
    system_cpu_usage: sinceBoot * 8e6,
    online_cpus: 8,
  };
};

export const stats = (received = 1000) => ({
  read: new Date().toISOString(),
  cpu_stats: processor(Date.now()),
  memory_stats: { usage: 1000, limit: 5000, stats: { total_inactive_file: 1 } },
  networks: { eth0: { rx_bytes: received, tx_bytes: 0 } },
});

const inspect = {
  State: { Running: true, StartedAt: "2026-12-21T16:20:01Z" },
  HostConfig: { RestartPolicy: { Name: "always" } },
};

/** A Docker with these containers; `statsOf` answers a stats call. */
export function dockerWith(
  containers: ReturnType<typeof listed>[],
  statsOf: (name: string) => unknown = () => stats(),
): Answer {
  return (path) => {
    if (path === "/info") return { NCPU: 8, MemTotal: 8000, OSType: "linux" };
    if (path === "/system/df") return {};
    if (path.startsWith("/containers/json")) return containers;
    const id = path.split("/")[2];
    const entry = containers.find(({ Id }) => Id === id)!;
    if (!path.includes("/stats?")) return { Id: id, ...inspect };
    const answer = statsOf(entry.Names[0].slice(1)) as object;
    if (path.includes("one-shot=true")) return answer;
    const earlier = Date.now() - 1000;
    return {
      ...answer,
      preread: new Date(earlier).toISOString(),
      precpu_stats: processor(earlier),
    };
  };
}

export const refuses: Answer = () => {
  throw Object.assign(new Error("connect ECONNREFUSED 192.0.2.1:2375"), {
    code: "ECONNREFUSED",
  });
};

/** A Docker that takes calls and answers none. */
export const hangs: Answer = () => new Promise(() => {});

/** The same Docker, but for one path. */
export function except(path: string, answer: Answer, rest: Answer): Answer {
  return (asked) => (asked.startsWith(path) ? answer(asked) : rest(asked));
}

export const countCalls = (part: string) =>
  docker.calls.filter((call) => call.includes(part)).length;

/** Let a round and what it starts finish, without moving the clock. */
export async function settle(): Promise<void> {
  for (let count = 0; count < 200; count++) await turn();
}

/** Whether a promise is done by now, without moving the clock. */
export async function isDone(promise: Promise<unknown>): Promise<boolean> {
  let done = false;
  void promise.finally(() => {
    done = true;
  });
  await settle();
  return done;
}

function deviceAt(name: string, dockerApi: string | null): DeviceEntry {
  return { name, dockerApi } as DeviceEntry;
}

/** Put another Docker behind the same device id. */
export function moveWorkstation(): void {
  DEVICES[AWAY] = deviceAt("Workstation 2", NEW_ENDPOINT);
}

/** An empty NAS, and a workstation that is off. */
export function reset(): void {
  docker.calls = [];
  docker.running = {};
  docker.mostAtOnce = 0;
  docker.answers = { [NAS]: dockerWith([]), [AWAY]: refuses };
  for (const id of Object.keys(PROJECTS)) delete PROJECTS[id];
  Object.assign(DEVICES, {
    [NAS]: deviceAt("Synology NAS", "unix:///docker.sock"),
    [AWAY]: deviceAt("Workstation 2", OLD_ENDPOINT),
    raspi: deviceAt("Raspberry Pi", null),
  });
}

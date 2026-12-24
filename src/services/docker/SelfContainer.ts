// ─── This Service's Own Container ───────────────────────────
// A stop, restart or rollback of the container this process runs in ends
// the process that carries it out, so the service has to know which one
// it is. The kernel and the files Docker mounts name it by id; where
// they do not, the registry's own entry names it.

import { readFileSync } from "node:fs";
import os from "node:os";
import { PROJECTS } from "../../config.ts";
import type { DeviceEntry } from "../../types.ts";

// one-value: allow — the registry's project id; deploy.sh holds an image name.
const OWN_PROJECT_ID = "portal-service";
const FULL_ID = /^[0-9a-f]{64}$/;

export interface ContainerIdentity {
  id: string;
  name: string;
}

/** Ids this process may run under, the surest first. A short id is a prefix. */
export function ownContainerIds(sources: {
  cgroup: string;
  mountinfo: string;
  hostname: string;
}): string[] {
  const ids: string[] = [];
  // cgroup v1: "4:memory:/docker/<id>"; systemd: ".../docker-<id>.scope".
  // The last id of a line is the innermost container.
  for (const line of sources.cgroup.split("\n")) {
    const found = line.match(/[0-9a-f]{64}/g);
    if (found) ids.push(found[found.length - 1]);
  }
  // Docker mounts the container's own hostname file. A process outside a
  // container sees other containers' mounts, but none at /etc/hostname.
  const mount = sources.mountinfo.match(
    /\/containers\/([0-9a-f]{64})\/\S+ \/etc\/(?:hostname|hosts|resolv\.conf) /,
  );
  if (mount) ids.push(mount[1]);
  if (/^[0-9a-f]{12}$/.test(sources.hostname)) ids.push(sources.hostname);
  return [...new Set(ids)];
}

function readText(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

let candidateIds: string[] | null = null;
/** The full id, once a listing has confirmed a candidate. */
let confirmedId: string | null = null;

function candidates(): string[] {
  candidateIds ??= ownContainerIds({
    cgroup: readText("/proc/self/cgroup"),
    mountinfo: readText("/proc/self/mountinfo"),
    hostname: os.hostname(),
  });
  return candidateIds;
}

/** For tests: the ids to go by, and nothing confirmed yet. */
export function resetOwnContainer(ids: string[] | null = null): void {
  candidateIds = ids;
  confirmedId = null;
}

function matches(id: string, candidate: string): boolean {
  return FULL_ID.test(candidate) ? id === candidate : id.startsWith(candidate);
}

/** Settle which container of a listing is this service's own. */
export function confirmOwnContainer(containers: ContainerIdentity[]): void {
  if (confirmedId) return;
  for (const candidate of candidates()) {
    const own = containers.find(({ id }) => matches(id, candidate));
    if (own) {
      confirmedId = own.id;
      return;
    }
  }
}

export function isOwnContainer(
  container: ContainerIdentity,
  device: DeviceEntry,
): boolean {
  if (confirmedId) return container.id === confirmedId;
  if (candidates().some((candidate) => matches(container.id, candidate))) {
    return true;
  }
  // By name only on the machine this service runs beside: the same name
  // elsewhere is another container.
  if (!device.dockerApi?.startsWith("unix://")) return false;
  const ownName = PROJECTS[OWN_PROJECT_ID]?.dockerProject || OWN_PROJECT_ID;
  return container.name === ownName;
}

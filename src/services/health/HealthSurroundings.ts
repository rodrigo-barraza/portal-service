// ─── Health Surroundings ────────────────────────────────────
// What a verdict needs besides the probe itself: the registry, the
// devices and the latest container list, read once per list of verdicts.

import { DEVICES, INFRASTRUCTURE, PROJECTS } from "../../config.ts";
import type { InfrastructureEntry, ProjectEntry } from "../../types.ts";
import { DeviceResolver } from "../../utils/DeviceResolver.ts";
import { knownContainers, staleDevices } from "./ContainerDirectory.ts";
import type { HealthSubject, HealthSurroundings } from "./HealthVerdict.ts";
import { probeOf } from "./InfrastructureProbes.ts";

export function serviceSubject(
  id: string,
  service: ProjectEntry,
): HealthSubject {
  return {
    id,
    name: service.name,
    kind: "service",
    projectType: service.projectType,
    url: service.url,
    device: service.device,
    dockerProject: service.dockerProject,
    watchdog: service.watchdog ?? null,
    hasOwnClient: false,
    uncheckable: null,
  };
}

export function infrastructureSubject(
  id: string,
  infra: InfrastructureEntry,
): HealthSubject {
  const { hasOwnClient, uncheckable } = probeOf(infra);
  return {
    id,
    name: infra.name,
    kind: "infrastructure",
    projectType: infra.projectType,
    url: infra.url,
    device: infra.device,
    dockerProject: null,
    watchdog: infra.watchdog ?? null,
    hasOwnClient,
    uncheckable,
  };
}

export function currentSurroundings(): HealthSurroundings {
  const deviceByHostname = new Map(
    Object.entries(DEVICES)
      .filter(([, device]) => device.hostname)
      .map(([deviceId, device]) => [device.hostname, deviceId]),
  );

  return {
    containers: knownContainers(),
    staleDevices: staleDevices(),
    subjects: [
      ...Object.entries(PROJECTS).map(([id, service]) =>
        serviceSubject(id, service),
      ),
      ...Object.entries(INFRASTRUCTURE).map(([id, infra]) =>
        infrastructureSubject(id, infra),
      ),
    ],
    localDevice: DeviceResolver.getLocalDeviceKey(),
    deviceName: (deviceId) => DEVICES[deviceId]?.name ?? deviceId,
    deviceOfHost: (hostname) => deviceByHostname.get(hostname) ?? null,
  };
}

/** Every registry entry's status, judged now from one look at its surroundings. */
export function statusesNow<Entry, Status>(
  registry: Record<string, Entry>,
  toStatus: (
    id: string,
    entry: Entry,
    surroundings: HealthSurroundings,
  ) => Status,
): Status[] {
  const surroundings = currentSurroundings();
  return Object.entries(registry).map(([id, entry]) =>
    toStatus(id, entry, surroundings),
  );
}

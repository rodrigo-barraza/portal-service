// ─── What Is Known of Each Docker Host ──────────────────────
// Everything read of one Docker hangs on one state, tied to the endpoint
// it was read from. The registry can give a device another endpoint while
// this runs: it then starts from nothing, and a read of the old host that
// is still under way ends in a state nobody looks at any more.

import { DEVICES } from "../../config.ts";
import type { ContainerSnapshot, DeviceSpecs } from "../../types.ts";
import { BackgroundReading } from "./BackgroundReading.ts";
import type { DockerTarget } from "./ContainerGuard.ts";
import { DeviceCollector } from "./DeviceCollector.ts";

export interface DeviceState {
  endpoint: string;
  collector: DeviceCollector;
  specs: BackgroundReading<DeviceSpecs>;
  disk: BackgroundReading<Record<string, unknown>>;
  /** The latest samples, for the charts. */
  history: ContainerSnapshot[];
  persistedAt: number;
}

const states = new Map<string, DeviceState>();

/** The registry's devices with a Docker of their own, or the one asked for. */
export function dockerTargets(deviceId?: string): DockerTarget[] {
  return Object.entries(DEVICES)
    .filter(
      ([id, { dockerApi }]) => dockerApi && (!deviceId || id === deviceId),
    )
    .map(([id, device]) => ({ id, device }));
}

/** Whether the registry still has this Docker behind the device. */
export function isCurrent({ id, device }: DockerTarget): boolean {
  return dockerTargets(id).some(
    (target) => target.device.dockerApi === device.dockerApi,
  );
}

/** Ask with a current target: one of a former Docker would start it anew. */
export function stateOf({ id, device }: DockerTarget): DeviceState {
  const endpoint = device.dockerApi ?? "";
  let state = states.get(id);
  if (state?.endpoint !== endpoint) {
    state = {
      endpoint,
      collector: new DeviceCollector(id),
      specs: new BackgroundReading(),
      disk: new BackgroundReading(),
      history: [],
      persistedAt: 0,
    };
    states.set(id, state);
  }
  return state;
}

/** Whether a state is still the one its device has. */
export function isInUse(deviceId: string, state: DeviceState): boolean {
  const [target] = dockerTargets(deviceId);
  return target !== undefined && stateOf(target) === state;
}

/** Let go of devices the registry no longer has. */
export function forgetRemovedDevices(): void {
  const known = new Set(dockerTargets().map(({ id }) => id));
  for (const id of states.keys()) if (!known.has(id)) states.delete(id);
}

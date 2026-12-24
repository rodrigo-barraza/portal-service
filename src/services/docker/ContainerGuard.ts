// ─── Before an Action on a Container ────────────────────────
// Every stop, restart, start and rollback goes through here, whichever
// route it came by: the service's own container is refused, and one
// container has one action at a time.

import { HttpError } from "@rodrigo-barraza/utilities-library/service";
import type { DeviceEntry } from "../../types.ts";
import { DockerClient } from "../../wrappers/DockerClient.ts";
import {
  DockerStatusError,
  describeDockerError,
} from "../../wrappers/DockerErrors.ts";
import type { ContainerInspect } from "./ContainerLifecycle.ts";
import { isOwnContainer, type ContainerIdentity } from "./SelfContainer.ts";

export interface DockerTarget {
  id: string;
  device: DeviceEntry;
}

export type GuardedAction = "start" | "stop" | "restart" | "rollback";

const OWN_CONTAINER_REFUSALS: Record<
  Exclude<GuardedAction, "start">,
  string
> = {
  stop: "This is the portal's own service. Stopping it from here would leave nothing to start it again.",
  restart:
    "This is the portal's own service. Restarting it from here would stop it before it could be started again.",
  rollback:
    "This is the portal's own service. Rolling it back from here would stop the program that does the work.",
};

/** What is being done, under the container's id and under its name. */
const running = new Map<string, GuardedAction>();

function refuseIfBusy(deviceId: string, references: string[]): void {
  for (const reference of references) {
    const action = running.get(`${deviceId}/${reference}`);
    if (action) {
      throw new HttpError(
        `A ${action} of this container is still running. Try again when it has finished.`,
        409,
      );
    }
  }
}

/** A name or a (short) id, as the one container it means. */
async function identify(
  target: DockerTarget,
  reference: string,
): Promise<ContainerIdentity> {
  try {
    const { Id, Name } = await DockerClient.dockerGetJson<ContainerInspect>(
      target.device,
      `/containers/${encodeURIComponent(reference)}/json`,
    );
    return { id: Id, name: (Name ?? reference).replace(/^\//, "") };
  } catch (error: unknown) {
    if (error instanceof DockerStatusError && error.statusCode === 404) {
      throw new HttpError(
        `${target.device.name} has no container called ${reference}.`,
        404,
      );
    }
    throw new HttpError(describeDockerError(error), 502);
  }
}

/** Run an action as the only one on its container, or refuse with a 409. */
export async function withContainer<T>(
  target: DockerTarget,
  reference: string,
  action: GuardedAction,
  run: (container: ContainerIdentity) => Promise<T>,
): Promise<T> {
  // Asked first by the name given: in the middle of a rollback the name
  // belongs to no container at all.
  refuseIfBusy(target.id, [reference]);
  const container = await identify(target, reference);
  if (action !== "start" && isOwnContainer(container, target.device)) {
    throw new HttpError(OWN_CONTAINER_REFUSALS[action], 409);
  }

  const references = [container.id, container.name];
  refuseIfBusy(target.id, references);
  const keys = references.map((value) => `${target.id}/${value}`);
  for (const key of keys) running.set(key, action);
  try {
    return await run(container);
  } finally {
    for (const key of keys) running.delete(key);
  }
}

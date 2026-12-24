import { waitAtMost } from "../../services/docker/BackgroundReading.ts";
import type { DockerTarget } from "../../services/docker/ContainerGuard.ts";
import {
  expireRollback,
  refreshRollback,
} from "../../services/docker/RollbackAvailability.ts";
import DockerStatsService from "../../services/DockerStatsService.ts";
import ServiceRegistryService from "../../services/ServiceRegistryService.ts";

/** The list first: it tells whether the container runs another image now. */
async function readAnew(target: DockerTarget, name: string): Promise<void> {
  await DockerStatsService.renewLists(target.id);
  await refreshRollback(target, name);
}

/**
 * An action on a container has ended, well or not: nothing read before it
 * may be shown as the present. No page waits for Docker, so the action does,
 * for a moment, and the page it answers finds the new state there.
 */
export async function containerChanged(
  target: DockerTarget,
  name: string,
): Promise<void> {
  expireRollback(target, name);
  await waitAtMost(readAnew(target, name));
  ServiceRegistryService.scheduleRecheck();
}

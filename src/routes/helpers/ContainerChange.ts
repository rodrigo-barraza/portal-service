import type { DockerTarget } from "../../services/docker/ContainerGuard.ts";
import { expireRollback } from "../../services/docker/RollbackAvailability.ts";
import DockerStatsService from "../../services/DockerStatsService.ts";
import ServiceRegistryService from "../../services/ServiceRegistryService.ts";

/**
 * An action on a container has ended, well or not: nothing read before it
 * may be shown as the present.
 */
export function containerChanged(target: DockerTarget, name: string): void {
  DockerStatsService.expireLists(target.id);
  expireRollback(target, name);
  ServiceRegistryService.scheduleRecheck();
}

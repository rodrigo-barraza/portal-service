// ─── Service Control Routes ─────────────────────────────────
// Lifecycle actions on a registry project's Docker container:
// restart / stop / start and image rollback. Mounted at /services.

import { Router, type Request, type Response } from "express";
import { getErrorMessage } from "@rodrigo-barraza/utilities-library";
import { HttpError } from "@rodrigo-barraza/utilities-library/service";
import { PROJECTS } from "../config.ts";
import type { ProjectEntry } from "../types.ts";
import DockerStatsService from "../services/DockerStatsService.ts";
import ServiceRegistryService from "../services/ServiceRegistryService.ts";
import {
  CONTAINER_ACTIONS,
  resolveDockerDevice,
  runContainerAction,
} from "../services/docker/ContainerActions.ts";
import {
  withContainer,
  type DockerTarget,
} from "../services/docker/ContainerGuard.ts";
import {
  getPreviousImage,
  rollbackToPreviousImage,
  type PreviousImageInfo,
} from "../services/docker/ContainerRollback.ts";
import { limitDockerCalls } from "../services/docker/DockerCallLimit.ts";
import logger from "../utils/logger.ts";
import { routeParam } from "../utils/http.ts";

const router = Router();

interface ContainerTarget {
  service: ProjectEntry;
  dockerProject: string;
  docker: DockerTarget;
}

/** The containers changed: neither page may answer from before that. */
function afterAction(deviceId: string): void {
  DockerStatsService.expireLists(deviceId);
  ServiceRegistryService.scheduleRecheck();
}

/** The project, its container name, and its Docker host — or a 404/400. */
function resolveContainerTarget(req: Request): ContainerTarget {
  const id = routeParam(req, "id");
  const service = Object.hasOwn(PROJECTS, id) ? PROJECTS[id] : undefined;
  if (!service) {
    throw new HttpError(`Unknown service: ${id}`, 404);
  }
  if (!service.dockerProject) {
    throw new HttpError(`${service.name} is not a containerized service`, 400);
  }

  const target = resolveDockerDevice(service.device);
  if (!target) {
    throw new HttpError(
      `No Docker API configured for device: ${service.device}`,
      400,
    );
  }

  return {
    service,
    dockerProject: service.dockerProject,
    docker: target,
  };
}

for (const action of CONTAINER_ACTIONS) {
  router.post(`/:id/${action}`, async (req: Request, res: Response) => {
    const { service, dockerProject, docker } = resolveContainerTarget(req);
    const message = await runContainerAction(
      docker,
      dockerProject,
      action,
      service.name,
    ).finally(() => afterAction(docker.id));
    res.json({
      success: true,
      service: service.name,
      device: docker.id,
      message,
    });
  });
}

interface RollbackStatus {
  available: boolean;
  reason?: string;
  service?: string;
  device?: string;
  previousImage?: PreviousImageInfo;
}

/** Whether a project's container has a `:previous` image to roll back to. */
async function rollbackStatus(service: ProjectEntry): Promise<RollbackStatus> {
  if (!service.dockerProject) {
    return { available: false, reason: "Not a containerized service" };
  }
  const target = resolveDockerDevice(service.device);
  if (!target) {
    return { available: false, reason: "No Docker API configured" };
  }

  const imageName = service.dockerProject;
  let previousImage;
  try {
    previousImage = await limitDockerCalls(target.id, () =>
      getPreviousImage(target.device, imageName),
    );
  } catch (error: unknown) {
    logger.warn(
      `[Rollback] Status check failed for ${service.name}: ${getErrorMessage(error)}`,
    );
    previousImage = null;
  }

  if (!previousImage) {
    return { available: false, reason: "No previous image found" };
  }
  return {
    available: true,
    service: service.name,
    device: target.id,
    previousImage,
  };
}

// Every containerized project at once, keyed by project id — the Containers
// and Projects pages ask for all of them on load, which as one request per
// card was ~44 round trips (each a Docker image inspect).
router.get("/rollback-status", async (_req: Request, res: Response) => {
  const containerized = Object.entries(PROJECTS).filter(
    ([, service]) => service.dockerProject,
  );
  const statuses = await Promise.all(
    containerized.map(([, service]) => rollbackStatus(service)),
  );
  res.json(
    Object.fromEntries(
      containerized.map(([id], index) => [id, statuses[index]]),
    ),
  );
});

router.get("/:id/rollback-status", async (req: Request, res: Response) => {
  const id = routeParam(req, "id");
  const service = Object.hasOwn(PROJECTS, id) ? PROJECTS[id] : undefined;
  if (!service) {
    throw new HttpError(`Unknown service: ${id}`, 404);
  }
  res.json(await rollbackStatus(service));
});

router.post("/:id/rollback", async (req: Request, res: Response) => {
  const { service, dockerProject, docker } = resolveContainerTarget(req);
  logger.info(`[Rollback] ${service.name} → swapping :latest and :previous`);

  let message: string;
  try {
    message = await withContainer(
      docker,
      dockerProject,
      "rollback",
      (container) =>
        rollbackToPreviousImage(docker.device, dockerProject, container),
    );
  } catch (error: unknown) {
    logger.error(
      `[Rollback] ${service.name} failed: ${getErrorMessage(error)}`,
    );
    throw error;
  } finally {
    afterAction(docker.id);
  }

  logger.success(`[Rollback] ${service.name}: ${message}`);
  res.json({
    success: true,
    service: service.name,
    device: docker.id,
    message,
  });
});

export default router;

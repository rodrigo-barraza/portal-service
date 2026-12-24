// ─── Logs Routes ────────────────────────────────────────────
// Container list + filtered SSE log streams from the Docker Engine API.
// SSE frames: `event: connected` → `data: {line, stream}`… → `event: meta`
// → `event: end` (or `event: error`); `: ping` comments keep followed
// streams alive through proxies.

import { Router, type Request, type Response } from "express";
import { getErrorMessage } from "@rodrigo-barraza/utilities-library";
import { HttpError } from "@rodrigo-barraza/utilities-library/service";
import { DEVICES } from "../config.ts";
import type { ContainerStats } from "../types.ts";
import DockerStatsService from "../services/DockerStatsService.ts";
import { VALID_CONTAINER_NAME_PATTERN } from "../services/docker/ContainerActions.ts";
import logger from "../utils/logger.ts";
import { queryParam, routeParam } from "../utils/http.ts";
import {
  minimumSeverityFor,
  parseRelativeTimeToUnixSeconds,
} from "./helpers/LogFilters.ts";
import { LogStream } from "./helpers/LogStream.ts";

const router = Router();

const DEFAULT_TAIL = 200;
const MAX_TAIL = 5000;

// ─── GET / — List loggable containers ──────────────────────────

router.get("/", async (_req: Request, res: Response) => {
  let containers: ContainerStats[] = [];
  try {
    // The answer has no word for a device still to be read.
    containers = await DockerStatsService.getAll(undefined, { first: true });
  } catch (error: unknown) {
    // The list degrades to empty rather than failing the Logs page
    logger.error(`[Logs] Failed to list containers: ${getErrorMessage(error)}`);
  }

  res.json({
    containers: containers.map((container) => ({
      id: container.name,
      name: container.name,
      image: container.image,
      state: container.state,
      status: container.status,
      device: container.device,
      deviceName: DEVICES[container.device]?.name || container.device,
    })),
  });
});

// ─── GET /:containerName — Stream filtered logs ────────────────

/**
 * The container by its place in the list, which does not depend on its
 * stats. With Docker away there may be no list to look in, and that is
 * not the same as "no such container".
 */
async function findContainer(
  name: string,
  deviceId: string | undefined,
): Promise<ContainerStats> {
  const named = (container: ContainerStats) => container.name === name;
  const known = (await DockerStatsService.getAll(deviceId)).find(named);
  if (known) return known;

  // It may be younger than the list.
  const containers = await DockerStatsService.getAll(deviceId, {
    newest: true,
  });
  const found = containers.find(named);
  if (found) return found;

  const unread = DockerStatsService.getDeviceReadings(deviceId).filter(
    (reading) => !reading.reachable,
  );
  if (containers.length === 0 && unread.length > 0) {
    throw new HttpError(
      unread.map((reading) => `${reading.name}: ${reading.error}`).join(" "),
      502,
    );
  }
  throw new HttpError(`Container not found: ${name}`, 404);
}

router.get("/:containerName", async (req: Request, res: Response) => {
  const containerName = routeParam(req, "containerName");
  if (!VALID_CONTAINER_NAME_PATTERN.test(containerName)) {
    throw new HttpError("Invalid container name", 400);
  }

  const { device: deviceId } = await findContainer(
    containerName,
    queryParam(req, "device"),
  );
  const device = DEVICES[deviceId];
  if (!device?.dockerApi) {
    throw new HttpError(
      `No Docker API configured for device: ${deviceId}`,
      400,
    );
  }

  const tail = Number.parseInt(queryParam(req, "tail") ?? "", 10);
  const level = queryParam(req, "level")?.toLowerCase() ?? null;
  const since = queryParam(req, "since") ?? null;

  await new LogStream(res, {
    containerName,
    deviceId,
    device,
    tail: Math.min(Math.max(tail || DEFAULT_TAIL, 1), MAX_TAIL),
    follow: req.query.follow === "1",
    level,
    minimumSeverity: minimumSeverityFor(level),
    search: queryParam(req, "search") ?? null,
    since,
    sinceTimestamp: since ? parseRelativeTimeToUnixSeconds(since) : null,
  }).run();
});

export default router;

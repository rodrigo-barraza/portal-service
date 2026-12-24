// ─── What Can Be Rolled Back ────────────────────────────────
// Whether each project has a `:previous` image, kept here for the pages
// that show it for every container at once. A deploy and a rollback move
// that tag and put another container in place, so a new image in the list
// of containers has it read again, as does every action from here.

import { getErrorMessage, minutes } from "@rodrigo-barraza/utilities-library";
import { PROJECTS } from "../../config.ts";
import type { ProjectEntry } from "../../types.ts";
import logger from "../../utils/logger.ts";
import { BackgroundReading } from "./BackgroundReading.ts";
import type { DockerTarget } from "./ContainerGuard.ts";
import { resolveDockerDevice } from "./ContainerActions.ts";
import { isCurrent, stateOf } from "./DeviceStates.ts";
import { limitDockerCalls } from "./DockerCallLimit.ts";
import { getPreviousImage, type PreviousImageInfo } from "./ImageTags.ts";

/** For what no list shows, such as an image pruned by hand. */
const REFRESH_AFTER_MS = minutes(10);
const RETRY_AFTER_MS = minutes(1);

export interface RollbackStatus {
  available: boolean;
  reason?: string;
  service?: string;
  device?: string;
  previousImage?: PreviousImageInfo;
}

interface KnownImage {
  reading: BackgroundReading<PreviousImageInfo | null>;
  /** The image its container ran when this was last looked at. */
  containerImageId: string | null;
}

/** By endpoint and image name. */
const known = new Map<string, KnownImage>();

function keyOf({ device }: DockerTarget, imageName: string): string {
  return `${device.dockerApi} ${imageName}`;
}

/** What is known of an image; a new reading is begun when it is due. */
function look(
  target: DockerTarget,
  imageName: string,
): { reading: KnownImage["reading"]; refreshed: Promise<void> | null } {
  const key = keyOf(target, imageName);
  let image = known.get(key);
  if (!image) {
    image = { reading: new BackgroundReading(), containerImageId: null };
    known.set(key, image);
  }

  const { collector } = stateOf(target);
  const containerImageId = collector.imageIdOf(imageName);
  if (containerImageId && containerImageId !== image.containerImageId) {
    if (image.containerImageId) image.reading.expire();
    image.containerImageId = containerImageId;
  }

  const { reading } = image;
  const isDue =
    !collector.isBackingOff && reading.isDue(REFRESH_AFTER_MS, RETRY_AFTER_MS);
  const refreshed = isDue
    ? reading.refresh(async () => {
        try {
          return await limitDockerCalls(target.device, () =>
            getPreviousImage(target.device, imageName),
          );
        } catch (error: unknown) {
          // Once, not at every retry of every image.
          if (reading.error === null) {
            logger.warn(
              `[Rollback] ${imageName}:previous was not read: ${getErrorMessage(error)}`,
            );
          }
          throw error;
        }
      })
    : null;
  return { reading, refreshed };
}

/** An action touched the container: what was read before it is not offered any more. */
export function expireRollback(target: DockerTarget, imageName: string): void {
  known.get(keyOf(target, imageName))?.reading.expire();
}

/**
 * Wait for an image that is due to be read. There is none to read where no
 * project has it, or where the device has another Docker by now.
 */
export async function refreshRollback(
  target: DockerTarget,
  imageName: string,
): Promise<void> {
  if (isCurrent(target) && known.has(keyOf(target, imageName))) {
    await look(target, imageName).refreshed;
  }
}

/** Read what is due, and forget what no project has any more. */
export function refreshRollbacks(): void {
  const wanted = new Set<string>();
  for (const { dockerProject, device } of Object.values(PROJECTS)) {
    const target = resolveDockerDevice(device);
    if (!target || !dockerProject) continue;
    wanted.add(keyOf(target, dockerProject));
    look(target, dockerProject);
  }
  for (const key of known.keys()) if (!wanted.has(key)) known.delete(key);
}

/**
 * Whether a project's container has a `:previous` image to roll back to, as
 * last read. The tags may have moved with a change made since: what was
 * read before it could name another image than a rollback would install.
 */
export function rollbackStatusOf(service: ProjectEntry): RollbackStatus {
  const { dockerProject } = service;
  if (!dockerProject) {
    return { available: false, reason: "Not a containerized service" };
  }
  const target = resolveDockerDevice(service.device);
  if (!target) {
    return { available: false, reason: "No Docker API configured" };
  }

  const { reading } = look(target, dockerProject);
  if (reading.isOutdated) {
    return {
      available: false,
      reason: reading.isUnanswered
        ? "The previous image has not been read yet"
        : "The previous image could not be read",
    };
  }
  if (!reading.value) {
    return { available: false, reason: "No previous image found" };
  }
  return {
    available: true,
    service: service.name,
    device: target.id,
    previousImage: reading.value,
  };
}

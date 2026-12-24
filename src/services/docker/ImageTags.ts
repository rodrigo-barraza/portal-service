// ─── The Two Tags of a Rollback ─────────────────────────────
// Every deploy re-tags the outgoing image as `<image>:previous`. A
// rollback swaps `:latest` and `:previous`, and a failed one puts them
// back as they were, a tag that was not there included. A deploy may move
// the same tags at any moment, so a tag is only put back while it still
// points where this rollback pointed it.

import { getErrorMessage } from "@rodrigo-barraza/utilities-library";
import type { DeviceEntry } from "../../types.ts";
import { DockerClient } from "../../wrappers/DockerClient.ts";
import logger from "../../utils/logger.ts";
import { expectStatus, post } from "./DockerCommands.ts";
import type { DockerConfig } from "./ReplacementConfig.ts";

export interface ImageInspect {
  Id: string;
  RepoTags?: string[] | null;
  Created?: string;
  Size?: number;
  Config?: DockerConfig & { Labels?: Record<string, string> | null };
}

export interface PreviousImageInfo {
  tag: string;
  created: string | null;
  size: number;
  gitSha: string | null;
  gitBranch: string | null;
  buildTime: string | null;
}

export interface TagSwap {
  device: DeviceEntry;
  imageName: string;
  runningImageId: string;
  previousImageId: string;
  /** null where there was no `:latest` before. */
  latestImageId: string | null;
}

export async function inspectImage(
  device: DeviceEntry,
  reference: string,
): Promise<ImageInspect | null> {
  const response = await DockerClient.dockerRequest(
    device,
    "GET",
    `/images/${encodeURIComponent(reference)}/json`,
    { timeout: 8_000 },
  );
  if (response.statusCode === 404) return null;
  expectStatus(
    response,
    [200],
    `The image ${reference} could not be inspected`,
  );
  return JSON.parse(response.body) as ImageInspect;
}

/** The `:previous` image a rollback would switch to, or null when there is none. */
export async function getPreviousImage(
  device: DeviceEntry,
  imageName: string,
): Promise<PreviousImageInfo | null> {
  const tag = `${imageName}:previous`;
  const image = await inspectImage(device, tag);
  if (!image) return null;

  const labels = image.Config?.Labels || {};
  return {
    tag,
    created: image.Created || null,
    size: image.Size || 0,
    gitSha: labels["git.sha"] || null,
    gitBranch: labels["git.branch"] || null,
    buildTime: labels["build.time"] || null,
  };
}

async function tagImage(
  { device, imageName }: TagSwap,
  imageId: string,
  tag: string,
): Promise<void> {
  await post(
    device,
    `/images/${encodeURIComponent(imageId)}/tag?repo=${encodeURIComponent(imageName)}&tag=${tag}`,
    [201],
    `The image could not be tagged as ${imageName}:${tag}`,
  );
}

/** Take a tag off an image that keeps another; the last one would take the image along. */
async function untagImage(
  device: DeviceEntry,
  name: string,
  image: ImageInspect,
): Promise<void> {
  if (!image.RepoTags?.some((tag) => tag !== name)) {
    throw new Error(`${name} is the only tag its image has left`);
  }
  expectStatus(
    await DockerClient.dockerRequest(
      device,
      "DELETE",
      `/images/${encodeURIComponent(name)}?noprune=true`,
    ),
    [200, 404],
    `The tag ${name} could not be removed`,
  );
}

/** `:previous` becomes what runs now, so a second rollback rolls forward. */
export async function swapTags(swap: TagSwap): Promise<void> {
  await tagImage(swap, swap.runningImageId, "previous");
  await tagImage(swap, swap.previousImageId, "latest");
}

/**
 * Undo `swapTags`, also a half done one. Resolves with a sentence on the
 * tags that could not be put back; empty when there are none.
 */
export async function restoreTags(swap: TagSwap): Promise<string> {
  const failed: string[] = [];
  const restore = async (
    tag: string,
    placed: string,
    original: string | null,
  ) => {
    const name = `${swap.imageName}:${tag}`;
    try {
      const current = await inspectImage(swap.device, name);
      if (current?.Id !== placed || placed === original) return;
      if (original) await tagImage(swap, original, tag);
      else await untagImage(swap.device, name, current);
    } catch (error: unknown) {
      logger.error(
        `[Rollback] ${name} was not put back: ${getErrorMessage(error)}`,
      );
      failed.push(name);
    }
  };

  // First, so that the older image has its tag back before it loses `:latest`.
  await restore("previous", swap.runningImageId, swap.previousImageId);
  await restore("latest", swap.previousImageId, swap.latestImageId);
  return failed.length > 0
    ? ` The image tag ${failed.join(" and ")} could not be put back: check it before the next deploy.`
    : "";
}

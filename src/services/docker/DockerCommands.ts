// ─── Commands to Docker ─────────────────────────────────────
// The calls that change something, and what a person reads when Docker
// refuses one.

import { HttpError } from "@rodrigo-barraza/utilities-library/service";
import type { DeviceEntry } from "../../types.ts";
import {
  DockerClient,
  type DockerResponse,
} from "../../wrappers/DockerClient.ts";
import {
  describeDockerError,
  tryParseDockerError,
} from "../../wrappers/DockerErrors.ts";

/** 502 carrying Docker's own message unless the response has one of `okStatuses`. */
export function expectStatus(
  response: DockerResponse,
  okStatuses: number[],
  failure: string,
): void {
  if (okStatuses.includes(response.statusCode)) return;
  throw new HttpError(
    `${failure}: ${tryParseDockerError(response.body) || `status ${response.statusCode}`}.`,
    502,
  );
}

export async function post(
  device: DeviceEntry,
  requestPath: string,
  okStatuses: number[],
  failure: string,
  options: { timeout?: number; body?: unknown } = {},
): Promise<DockerResponse> {
  let response: DockerResponse;
  try {
    response = await DockerClient.dockerRequest(
      device,
      "POST",
      requestPath,
      options,
    );
  } catch (error: unknown) {
    throw new HttpError(`${failure}: ${describeDockerError(error)}`, 502);
  }
  expectStatus(response, okStatuses, failure);
  return response;
}

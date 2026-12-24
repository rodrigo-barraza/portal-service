// ─── Container Actions ──────────────────────────────────────
// restart / stop / start through the Docker Engine API, shared by the
// registry-level routes (/services/:id/…) and the name-level routes
// (/containers/:name/…).

import { HttpError } from "@rodrigo-barraza/utilities-library/service";
import { DEVICES } from "../../config.ts";
import type { DeviceEntry } from "../../types.ts";
import {
  DockerClient,
  type DockerResponse,
} from "../../wrappers/DockerClient.ts";
import {
  describeDockerError,
  tryParseDockerError,
} from "../../wrappers/DockerErrors.ts";
import logger from "../../utils/logger.ts";
import {
  withContainer,
  type DockerTarget,
  type GuardedContainer,
} from "./ContainerGuard.ts";
import { ensureRunning } from "./ContainerRunning.ts";

export type ContainerAction = "restart" | "stop" | "start";

export const CONTAINER_ACTIONS: readonly ContainerAction[] = [
  "restart",
  "stop",
  "start",
];

// Docker container names: alphanumeric start, then [a-zA-Z0-9_.-].
// Anything else could rewrite the Engine API request path or query
// (e.g. a %2F-encoded name).
export const VALID_CONTAINER_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;

// Docker abandons a stop or restart whose request ends, and may leave the
// container stopped, so a slow one is waited for well past its 10 s grace.
const ACTION_TIMEOUT_MS = 120_000;

interface ActionSpec {
  /** Engine API path suffix after /containers/{name}. */
  path: string;
  label: string;
  done: string;
  /** Message for 304 Not Modified (already in the target state), if the action has one. */
  alreadyDone: string | null;
}

const ACTION_SPECS: Record<ContainerAction, ActionSpec> = {
  restart: {
    path: "/restart?t=10",
    label: "Restart",
    done: "Container restarted",
    alreadyDone: null,
  },
  stop: {
    path: "/stop?t=10",
    label: "Stop",
    done: "Container stopped",
    alreadyDone: "Container already stopped",
  },
  start: {
    path: "/start",
    label: "Start",
    done: "Container started",
    alreadyDone: "Container already running",
  },
};

/** A registry device that has a Docker API endpoint, or null. */
export function resolveDockerDevice(deviceId: string): DockerTarget | null {
  const device = Object.hasOwn(DEVICES, deviceId)
    ? DEVICES[deviceId]
    : undefined;
  if (!device || !device.dockerApi) return null;
  return { id: deviceId, device };
}

/**
 * What became of a restart whose answer never came. Docker may have been
 * cut off after the stop, and then it is started here; or it never heard of
 * the restart, and then the same process still runs, however well it looks.
 */
async function settleRestart(
  device: DeviceEntry,
  container: GuardedContainer,
  error: unknown,
): Promise<DockerResponse> {
  const reason = describeDockerError(error);
  const now = await ensureRunning(device, container.id);
  if (!now) {
    throw new HttpError(
      `${reason} The container has not been seen running since: look at it, and start it by hand.`,
      502,
    );
  }
  const startedAt = now.State?.StartedAt;
  if (startedAt && startedAt !== container.startedAt) {
    return { statusCode: 204, body: "" };
  }
  throw new HttpError(
    `${reason} The container still runs as it did before, so it was not restarted.`,
    502,
  );
}

async function send(
  device: DeviceEntry,
  container: GuardedContainer,
  action: ContainerAction,
): Promise<DockerResponse> {
  try {
    return await DockerClient.dockerRequest(
      device,
      "POST",
      `/containers/${container.id}${ACTION_SPECS[action].path}`,
      { timeout: ACTION_TIMEOUT_MS },
    );
  } catch (error: unknown) {
    if (action === "restart") return settleRestart(device, container, error);
    throw new HttpError(describeDockerError(error), 502);
  }
}

/**
 * Run one lifecycle action. Resolves with the user-facing message; throws
 * an HttpError otherwise: 409 for a refusal (see ContainerGuard), 502 with
 * Docker's own error text when Docker failed.
 */
export function runContainerAction(
  target: DockerTarget,
  containerName: string,
  action: ContainerAction,
  logLabel: string = containerName,
): Promise<string> {
  const spec = ACTION_SPECS[action];
  return withContainer(target, containerName, action, async (container) => {
    logger.info(`[${spec.label}] ${logLabel} → ${container.id.slice(0, 12)}`);
    const { statusCode, body } = await send(target.device, container, action);
    const alreadyDone = statusCode === 304 ? spec.alreadyDone : null;

    if (statusCode === 204 || alreadyDone) {
      logger.success(
        `[${spec.label}] ${logLabel}: ${alreadyDone ?? spec.done}`,
      );
      return alreadyDone ?? spec.done;
    }

    const message =
      tryParseDockerError(body) || `Docker API error: ${statusCode}`;
    logger.error(`[${spec.label}] Failed for ${logLabel}: ${message}`);
    throw new HttpError(message, 502);
  });
}

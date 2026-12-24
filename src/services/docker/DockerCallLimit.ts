// ─── Reads per Docker Host ──────────────────────────────────
// Every read of a Docker host shares one limit, so a page load cannot put
// a hundred requests on a machine short of memory. Lifecycle actions and
// log streams do not wait here.

import type { DeviceEntry } from "../../types.ts";
import { createLimiter, type Limiter } from "../../utils/limiter.ts";

// Before 24.0.7 Docker samples whatever is being asked for in one pass a
// second, one container after the other. More calls at once do not add to
// that work, they share a pass: 54 containers take three passes, where
// eight calls at once would take eight. Later versions sample at once.
export const MAX_DOCKER_CALLS_PER_DEVICE = 32;

/** By endpoint: calls that hang on a host must not hold up its successor. */
const limiters = new Map<string, Limiter>();

export function limitDockerCalls<T>(
  device: DeviceEntry,
  call: () => Promise<T>,
  options?: { urgent?: boolean },
): Promise<T> {
  const endpoint = device.dockerApi ?? "";
  let limiter = limiters.get(endpoint);
  if (!limiter) {
    limiter = createLimiter(MAX_DOCKER_CALLS_PER_DEVICE);
    limiters.set(endpoint, limiter);
  }
  return limiter(call, options);
}

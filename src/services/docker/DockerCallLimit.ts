// ─── Reads per Docker Host ──────────────────────────────────
// Every read of a Docker host shares one limit, so a page load cannot put
// a hundred requests on a machine short of memory. Lifecycle actions and
// log streams do not wait here.

import { createLimiter, type Limiter } from "../../utils/limiter.ts";

export const MAX_DOCKER_CALLS_PER_DEVICE = 8;

const limiters = new Map<string, Limiter>();

export function limitDockerCalls<T>(
  deviceId: string,
  call: () => Promise<T>,
  options?: { urgent?: boolean },
): Promise<T> {
  let limiter = limiters.get(deviceId);
  if (!limiter) {
    limiter = createLimiter(MAX_DOCKER_CALLS_PER_DEVICE);
    limiters.set(deviceId, limiter);
  }
  return limiter(call, options);
}

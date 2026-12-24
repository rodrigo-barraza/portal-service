// ─── Reads per Docker Host ──────────────────────────────────
// Every read of a Docker host shares one limit, so a page load cannot put
// a hundred requests on a machine short of memory. Lifecycle actions and
// log streams do not wait here.

import { createLimiter, type Limiter } from "../../utils/limiter.ts";

// Before 24.0.7 Docker samples whatever is being asked for in one pass a
// second, one container after the other. More calls at once do not add to
// that work, they share a pass: 54 containers take three passes, where
// eight calls at once would take eight. Later versions sample at once.
export const MAX_DOCKER_CALLS_PER_DEVICE = 32;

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

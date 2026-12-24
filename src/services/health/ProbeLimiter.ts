// ─── Probe Limiter ──────────────────────────────────────────
// Every health probe — services and infrastructure alike — takes one of a
// fixed number of slots, so a round never lands on the NAS all at once.
// The caller starts its clock inside the task: the wait for a slot is
// neither part of a probe's deadline nor of its response time.

import { HEALTH_CHECK_CONCURRENCY } from "../../config.ts";
import { createLimiter } from "../../utils/limiter.ts";

export const runProbe = createLimiter(HEALTH_CHECK_CONCURRENCY);

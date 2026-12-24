// ─── Request Logger Middleware ──────────────────────────────
// Delegates to @rodrigo-barraza/utilities-library/service's standard
// implementation, which logs each request's path as it came. A watchdog
// heartbeat carries its push token in that path (the URL is the secret,
// see WatchdogRoutes), so the token is masked on its way to the log.
// ─────────────────────────────────────────────────────────────

import type { Logger } from "@rodrigo-barraza/utilities-library/node";
import { createRequestLoggerMiddleware } from "@rodrigo-barraza/utilities-library/service";
import logger from "../utils/logger.ts";

// Any spelling the router or a mistyped URL could give the prefix
const PUSH_TOKEN_IN_PATH = /(\/+watchdog\/+heartbeat\/+)[^/?#]+/gi;

export function maskPushToken(path: string): string {
  return path.replace(PUSH_TOKEN_IN_PATH, "$1***");
}

/** A logger for the shared middleware that never sees the token. */
export function createMaskingRequestLogger(target: Pick<Logger, "request">) {
  return {
    request(...[method, path, ...rest]: Parameters<Logger["request"]>): void {
      target.request(method, maskPushToken(path), ...rest);
    },
  };
}

export const requestLoggerMiddleware = createRequestLoggerMiddleware(
  createMaskingRequestLogger(logger),
  { identityAware: false },
);

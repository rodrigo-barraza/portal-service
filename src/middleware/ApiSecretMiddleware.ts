// ─── API Secret Gate ────────────────────────────────────────
// Every route answers only a caller that holds portal-service's API
// secret (owner, 2026-11-16, asked whether api.portal.rod.dev should
// require the admin sign-in: "Yes"). The portal's pages reach this
// service through portal-client's own server, which checks the admin
// for every request and adds the secret there; tools-service holds it
// for its analytics tools. The secret never reaches a browser.
//
// Open to anyone: the container's health check (`/health`), and the
// watchdog's heartbeats (`/watchdog/heartbeat/:token/...`), which carry
// a token of their own (see WatchdogRoutes). A CORS preflight carries
// no header of ours, so it passes; the request it precedes does not.

import { timingSafeEqual } from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import { AUTH_HEADERS } from "@rodrigo-barraza/utilities-library/taxonomy";

/** Whether anyone may call `path` without the secret. */
export function isOpenPath(path: string): boolean {
  return (
    path === "/health" ||
    path.startsWith("/health/") ||
    path.startsWith("/watchdog/heartbeat/")
  );
}

function sameSecret(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * The gate. `secret` defaults to the process's environment, which boot.ts
 * fills from the vault once, at the start: a secret the vault serves later,
 * or a changed one, takes a restart. With none configured the service
 * refuses every gated request rather than answer them open.
 */
export function requireApiSecret(
  secret: () => string | undefined = () =>
    process.env.PORTAL_SERVICE_API_SECRET,
) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (req.method === "OPTIONS" || isOpenPath(req.path)) {
      next();
      return;
    }
    const expected = secret();
    if (!expected) {
      res
        .status(503)
        .json({ error: "portal-service has no API secret configured" });
      return;
    }
    const given = req.get(AUTH_HEADERS.apiSecret);
    if (!given || !sameSecret(given, expected)) {
      res.status(401).json({ error: "Unauthorized" });
      return;
    }
    next();
  };
}

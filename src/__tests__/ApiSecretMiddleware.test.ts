// ── The API secret gate — who reaches portal-service's routes ──

import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import express from "express";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  isOpenPath,
  requireApiSecret,
} from "../middleware/ApiSecretMiddleware.ts";

const SECRET = "the-portal-secret";
let configured: string | undefined = SECRET;
let server: ReturnType<ReturnType<typeof express>["listen"]>;
let base = "";

beforeAll(async () => {
  const app = express();
  app.use(requireApiSecret(() => configured));
  app.use((_req, res) => {
    res.json({ reached: true });
  });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => {
  server.close();
});

const call = (path: string, init: RequestInit = {}) =>
  fetch(`${base}${path}`, init);

describe("requireApiSecret", () => {
  it("refuses a gated route to a caller without the secret, or with another", async () => {
    for (const path of [
      "/",
      "/session-analytics/sessions",
      "/containers/web/restart",
      "/watchdog",
      "/object-store/buckets",
    ]) {
      expect((await call(path)).status, path).toBe(401);
      expect(
        (await call(path, { headers: { "x-api-secret": "nope" } })).status,
        path,
      ).toBe(401);
    }
    const post = await call("/services/x/restart", { method: "POST" });
    expect(post.status).toBe(401);
  });

  it("lets the secret's holder through", async () => {
    const answer = await call("/session-analytics/sessions", {
      headers: { "x-api-secret": SECRET },
    });
    expect(answer.status).toBe(200);
    expect(await answer.json()).toEqual({ reached: true });
  });

  it("keeps the health check and the watchdog's token-signed heartbeats open", async () => {
    for (const path of ["/health", "/watchdog/heartbeat/token/project"]) {
      expect((await call(path)).status, path).toBe(200);
    }
    expect(
      (await call("/watchdog/heartbeat/token/project/fail", { method: "POST" }))
        .status,
    ).toBe(200);
    // A CORS preflight carries no header of ours; the request after it does.
    expect((await call("/services", { method: "OPTIONS" })).status).toBe(200);
  });

  it("answers nobody when no secret is configured, rather than everybody", async () => {
    configured = undefined;
    try {
      expect((await call("/services")).status).toBe(503);
      expect(
        (await call("/services", { headers: { "x-api-secret": "" } })).status,
      ).toBe(503);
      expect((await call("/health")).status).toBe(200);
    } finally {
      configured = SECRET;
    }
  });

  it("opens only the health check and the heartbeats", () => {
    expect(isOpenPath("/health")).toBe(true);
    expect(isOpenPath("/watchdog/heartbeat/a/b")).toBe(true);
    for (const path of [
      "/",
      "/watchdog",
      "/watchdog/status",
      "/healthz",
      "/services/health",
    ])
      expect(isOpenPath(path), path).toBe(false);
  });
});

describe("index.ts", () => {
  it("mounts the gate before its first route", () => {
    const source = readFileSync(
      fileURLToPath(new URL("../index.ts", import.meta.url)),
      "utf8",
    );
    const gate = source.indexOf("app.use(requireApiSecret(");
    const firstRoute = Math.min(
      ...[/^app\.(get|post|put|patch|delete|all)\(/m, /^app\.use\("\//m]
        .map((pattern) => source.search(pattern))
        .filter((at) => at >= 0),
    );
    expect(gate).toBeGreaterThan(0);
    expect(gate).toBeLessThan(firstRoute);
  });
});

// The push token is the whole authorization of a heartbeat and travels in
// its path; the request log must never hold it.

import { EventEmitter } from "node:events";
import type { Request, Response } from "express";
import { describe, expect, it, vi } from "vitest";
import { createRequestLoggerMiddleware } from "@rodrigo-barraza/utilities-library/service";
import {
  createMaskingRequestLogger,
  maskPushToken,
} from "../RequestLoggerMiddleware.ts";

describe("maskPushToken", () => {
  it("masks the token wherever a heartbeat path carries it", () => {
    for (const [path, masked] of [
      [
        "/watchdog/heartbeat/s3cret/lupos-bot",
        "/watchdog/heartbeat/***/lupos-bot",
      ],
      [
        "/watchdog/heartbeat/s3cret/lupos-bot/fail?x=1",
        "/watchdog/heartbeat/***/lupos-bot/fail?x=1",
      ],
      ["/watchdog/heartbeat/s3cret", "/watchdog/heartbeat/***"],
      ["/Watchdog/HEARTBEAT/s3cret?x", "/Watchdog/HEARTBEAT/***?x"],
      ["//watchdog//heartbeat//s3cret/a", "//watchdog//heartbeat//***/a"],
    ]) {
      expect(maskPushToken(path)).toBe(masked);
    }
  });

  it("leaves every other path alone", () => {
    expect(maskPushToken("/watchdog")).toBe("/watchdog");
    expect(maskPushToken("/logs/portal-service?tail=5")).toBe(
      "/logs/portal-service?tail=5",
    );
  });
});

describe("the request log", () => {
  it("never receives the token", () => {
    const request = vi.fn();
    const middleware = createRequestLoggerMiddleware(
      createMaskingRequestLogger({ request }),
      { identityAware: false },
    );
    const res = Object.assign(new EventEmitter(), {
      statusCode: 200,
      getHeader: () => undefined,
    }) as unknown as Response;
    const req = {
      method: "POST",
      originalUrl: "/watchdog/heartbeat/s3cret/lupos-bot",
      headers: {},
    } as unknown as Request;

    middleware(req, res, () => {});
    res.emit("finish");
    expect(request).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(request.mock.calls)).not.toContain("s3cret");
    expect(request.mock.calls[0][1]).toBe("/watchdog/heartbeat/***/lupos-bot");
  });
});

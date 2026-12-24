import { describe, expect, it } from "vitest";
import { healthWaitMs } from "../ReplacementWatch.ts";

const SECOND = 1e9;

describe("healthWaitMs", () => {
  it("is the start period and every allowed failure", () => {
    expect(
      healthWaitMs({
        Test: ["CMD-SHELL", "curl localhost"],
        StartPeriod: 20 * SECOND,
        Interval: 10 * SECOND,
        Timeout: 5 * SECOND,
        Retries: 4,
      }),
    ).toBe(80_000);
  });

  it("goes by Docker's defaults for what is not set", () => {
    expect(healthWaitMs({ Test: ["CMD", "check"] })).toBe(180_000);
  });

  it("is null without a health check", () => {
    expect(healthWaitMs(undefined)).toBeNull();
    expect(healthWaitMs({ Test: ["NONE"] })).toBeNull();
    expect(healthWaitMs({ Interval: SECOND })).toBeNull();
  });
});

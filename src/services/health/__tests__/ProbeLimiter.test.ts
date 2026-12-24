import { describe, expect, it } from "vitest";
import { createLimiter } from "../ProbeLimiter.ts";

describe("createLimiter", () => {
  it("never runs more than the limit at once, and runs everything", async () => {
    const run = createLimiter(8);
    let active = 0;
    let peak = 0;
    const results = await Promise.all(
      Array.from({ length: 50 }, (_, index) =>
        run(async () => {
          active++;
          peak = Math.max(peak, active);
          await new Promise((resolve) => setTimeout(resolve, 1));
          active--;
          return index;
        }),
      ),
    );
    expect(peak).toBe(8);
    expect(results).toHaveLength(50);
  });

  it("gives a failed task's slot back", async () => {
    const run = createLimiter(1);
    await expect(
      run(async () => {
        throw new Error("probe failed");
      }),
    ).rejects.toThrow("probe failed");
    await expect(run(async () => "next")).resolves.toBe("next");
  });
});

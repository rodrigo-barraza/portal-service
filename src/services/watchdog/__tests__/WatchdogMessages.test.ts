import { describe, expect, it } from "vitest";
import {
  dailyMessageDue,
  formatDuration,
  packLines,
  stillDownLines,
} from "../WatchdogMessages.ts";
import { newState, observeDown, observeUp } from "../WatchdogState.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

function lines(...texts: string[]) {
  return texts.map((line) => ({ line }));
}

function downState(name: string, sinceMs: number) {
  const state = newState({
    id: name,
    name,
    kind: "service",
    mode: "pull",
    device: null,
  });
  observeDown(state, sinceMs, "It refuses connections");
  return state;
}

describe("packLines", () => {
  it("fills messages up to the limit, splits beyond it, and says which line went where", () => {
    expect(packLines(lines("a", "b", "c"), 10)).toEqual([
      { message: "a\nb\nc", items: lines("a", "b", "c") },
    ]);
    expect(packLines(lines("aaaa", "bbbb", "cccc"), 9)).toEqual([
      { message: "aaaa\nbbbb", items: lines("aaaa", "bbbb") },
      { message: "cccc", items: lines("cccc") },
    ]);
  });

  it("clips a single overlong line", () => {
    const [{ message }] = packLines(lines("x".repeat(50)), 10);
    expect(message).toHaveLength(10);
    expect(message.endsWith("…")).toBe(true);
  });
});

describe("formatDuration", () => {
  it("uses the largest unit that still says something", () => {
    expect(formatDuration(45_000)).toBe("45s");
    expect(formatDuration(5 * 60_000)).toBe("5m");
    expect(formatDuration(30 * HOUR)).toBe("30h");
    expect(formatDuration(42 * DAY)).toBe("42d");
  });
});

describe("dailyMessageDue", () => {
  // British Columbia stopped changing its clocks in 2026, which only newer
  // time zone data knows; 2025 reads the same in all of it.
  const NINE_IN_WINTER = Date.UTC(2025, 11, 23, 17);
  const NINE_IN_SUMMER = Date.UTC(2025, 6, 1, 16);

  it("is due from nine in Vancouver, in winter and in summer", () => {
    expect(dailyMessageDue(NINE_IN_WINTER - 60_000, null)).toBeNull();
    expect(dailyMessageDue(NINE_IN_WINTER, null)).toBe("2025-12-23");
    expect(dailyMessageDue(NINE_IN_SUMMER - 60_000, null)).toBeNull();
    expect(dailyMessageDue(NINE_IN_SUMMER, null)).toBe("2025-07-01");
  });

  it("is due once a day, and not at all late in the day", () => {
    expect(dailyMessageDue(NINE_IN_WINTER, "2025-12-23")).toBeNull();
    expect(dailyMessageDue(NINE_IN_WINTER, "2025-12-22")).toBe("2025-12-23");
    expect(dailyMessageDue(NINE_IN_WINTER + 3 * HOUR, "2025-12-22")).toBeNull();
  });
});

describe("stillDownLines", () => {
  const now = Date.UTC(2026, 11, 23, 17);

  it("lists only what has been down for over a day, longest first", () => {
    const recovered = downState("recovered", now - 9 * DAY);
    observeUp(recovered, now);
    expect(
      stillDownLines(
        [
          downState("two-days", now - 2 * DAY),
          downState("an-hour", now - HOUR),
          downState("six-weeks", now - 42 * DAY),
          recovered,
        ],
        now,
      ).map(({ line }) => line),
    ).toEqual([
      "**Still down** after more than a day:",
      "• **six-weeks** for 42d — It refuses connections",
      "• **two-days** for 2d — It refuses connections",
    ]);
  });

  it("is empty when nothing is", () => {
    expect(stillDownLines([downState("an-hour", now - HOUR)], now)).toEqual([]);
  });
});

import { describe, expect, it } from "vitest";
import {
  addToDay,
  summarizeDays,
  toTimeSeries,
  type DailyCounts,
} from "../DailyCounts.ts";

const NOON = Date.parse("2025-06-03T12:00:00Z");

function days(...entries: Array<[string, number, number, number]>) {
  const counts: DailyCounts = new Map();
  for (const [date, requests, errors, unknown] of entries)
    addToDay(counts, date, { requests, errors, unknown });
  return counts;
}

describe("toTimeSeries", () => {
  it("adds a day's counts up, oldest day first", () => {
    const series = toTimeSeries(
      days(
        ["2025-06-02", 4, 1, 1],
        ["2025-06-01", 2, 0, 0],
        ["2025-06-02", 6, 0, 2],
      ),
      null,
      NOON,
    );
    expect(series).toEqual([
      expect.objectContaining({ date: "2025-06-01", requests: 2 }),
      {
        date: "2025-06-02",
        requests: 10,
        successRequests: 6,
        errorRequests: 1,
        unknownRequests: 3,
        partial: false,
      },
    ]);
  });

  it("marks today, and the day a period starts in the middle of", () => {
    const counts = days(
      ["2025-06-01", 1, 0, 0],
      ["2025-06-02", 1, 0, 0],
      ["2025-06-03", 1, 0, 0],
    );
    const partial = (firstDay: string | null) =>
      toTimeSeries(counts, firstDay, NOON).map((day) => day.partial);
    expect(partial("2025-06-01")).toEqual([true, false, true]);
    expect(partial(null)).toEqual([false, false, true]);
  });
});

describe("summarizeDays", () => {
  it("has no error rate when no outcome is recorded", () => {
    expect(summarizeDays(days(["2025-06-01", 3, 0, 3]), null)).toMatchObject({
      totalRequests: 3,
      successRequests: 0,
      errorRate: null,
    });
    expect(summarizeDays(new Map(), null).errorRate).toBeNull();
  });

  it("takes the unknown ones out of the error rate's denominator", () => {
    expect(summarizeDays(days(["2025-06-01", 10, 2, 2]), null).errorRate).toBe(
      0.25,
    );
  });
});

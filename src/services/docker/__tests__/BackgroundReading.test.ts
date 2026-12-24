import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BackgroundReading, waitAtMost } from "../BackgroundReading.ts";

beforeEach(() => void vi.useFakeTimers({ now: 1_000_000 }));
afterEach(() => void vi.useRealTimers());

const later = <T>(value: T, milliseconds: number) =>
  new Promise<T>((resolve) => setTimeout(resolve, milliseconds, value));

describe("BackgroundReading", () => {
  it("shares one try, and dates the answer by when it was asked for", async () => {
    const reading = new BackgroundReading<string>();
    const take = vi.fn(() => later("first", 500));
    const both = Promise.all([reading.refresh(take), reading.refresh(take)]);
    expect(reading.isUnanswered).toBe(true);
    await vi.advanceTimersByTimeAsync(500);
    await both;
    expect(take).toHaveBeenCalledOnce();
    expect(reading).toMatchObject({
      value: "first",
      readAt: 1_000_000,
      error: null,
      isUnanswered: false,
      isOutdated: false,
    });
  });

  it("keeps the last good answer beside the reason of a failure", async () => {
    const reading = new BackgroundReading<string>();
    await reading.refresh(async () => "good");
    const failure = new Error("away");
    await reading.refresh(() => Promise.reject(failure));
    expect(reading).toMatchObject({ value: "good", error: failure });
    expect(reading.isDue(1000, 200)).toBe(false);
    vi.advanceTimersByTime(200);
    expect(reading.isDue(1000, 200)).toBe(true);
  });

  it("does not take an answer from before a change for the present", async () => {
    const reading = new BackgroundReading<string>();
    const before = reading.refresh(() => later("before", 500));
    reading.expire();
    const after = reading.refresh(() => later("after", 500));
    await vi.advanceTimersByTimeAsync(500);
    await before;
    expect(reading).toMatchObject({
      value: "before",
      isUnanswered: true,
      isOutdated: true,
    });
    await vi.advanceTimersByTimeAsync(500);
    await after;
    expect(reading).toMatchObject({
      value: "after",
      isUnanswered: false,
      isOutdated: false,
    });
  });

  it("is answered, but still outdated, when the try after a change fails", async () => {
    const reading = new BackgroundReading<string>();
    await reading.refresh(async () => "before");
    reading.expire();
    await reading.refresh(() => Promise.reject(new Error("away")));
    expect(reading.isUnanswered).toBe(false);
    expect(reading.isOutdated).toBe(true);
  });
});

describe("waitAtMost", () => {
  it("ends with the work, or when the time is up", async () => {
    const ended = vi.fn();
    void waitAtMost(later("quick", 100), 1000).then(ended);
    await vi.advanceTimersByTimeAsync(100);
    expect(ended).toHaveBeenCalledTimes(1);
    void waitAtMost(new Promise(() => {}), 1000).then(ended);
    await vi.advanceTimersByTimeAsync(999);
    expect(ended).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(ended).toHaveBeenCalledTimes(2);
  });
});

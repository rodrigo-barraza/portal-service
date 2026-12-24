import { describe, it, expect } from "vitest";
import { createLimiter } from "../limiter.ts";

/** A task that ends when told to, and notes when it began. */
function controlled(name: string, began: string[]) {
  let finish = () => {};
  const done = new Promise<void>((resolve) => (finish = resolve));
  const task = () => {
    began.push(name);
    return done;
  };
  return { task, finish: () => finish() };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

describe("createLimiter", () => {
  it("runs no more than its limit, and the rest in order", async () => {
    const run = createLimiter(2);
    const began: string[] = [];
    const tasks = ["a", "b", "c", "d"].map((name) => controlled(name, began));
    const all = tasks.map(({ task }) => run(task));

    await settle();
    expect(began).toEqual(["a", "b"]);
    tasks[1].finish();
    await settle();
    expect(began).toEqual(["a", "b", "c"]);

    for (const { finish } of tasks) finish();
    await Promise.all(all);
    expect(began).toEqual(["a", "b", "c", "d"]);
  });

  it("puts an urgent task ahead of the waiting ones", async () => {
    const run = createLimiter(1);
    const began: string[] = [];
    const first = controlled("first", began);
    const waiting = controlled("waiting", began);
    const urgent = controlled("urgent", began);
    const all = [
      run(first.task),
      run(waiting.task),
      run(urgent.task, { urgent: true }),
    ];

    for (const { finish } of [first, waiting, urgent]) finish();
    await Promise.all(all);
    expect(began).toEqual(["first", "urgent", "waiting"]);
  });

  it("gives the slot of a failed task to the next one", async () => {
    const run = createLimiter(1);
    const failed = run(() => Promise.reject(new Error("no")));
    const next = run(async () => "ran");
    await expect(failed).rejects.toThrow("no");
    await expect(next).resolves.toBe("ran");
    await expect(run(async () => "again")).resolves.toBe("again");
  });
});

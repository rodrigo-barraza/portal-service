// ─── Daily Report ───────────────────────────────────────────
// Once a day: what has been down for over a day, or nothing when nothing
// has. A long list takes several messages; which targets were told of is
// remembered, so a refusal in the middle repeats none of them, and what is
// left is looked at again before it is told.

import { MILLISECONDS_PER_MINUTE } from "@rodrigo-barraza/utilities-library";
import {
  dailyMessageDue,
  packLines,
  stillDownLines,
} from "./WatchdogMessages.ts";
import { FIRST_LOOK_MS, type WatchdogState } from "./WatchdogState.ts";

export interface DailyProgress {
  /** The last day that was reported in full, or had nothing to report. */
  lastDay: string | null;
  /** A report of which a part went out, with the ids it told of. */
  report: { day: string; toldIds: string[] } | null;
}

export function newDailyProgress(): DailyProgress {
  return { lastDay: null, report: null };
}

/**
 * Whether the states can be reported on. After a start, health rounds take
 * a while to look at everything, and a day settled before that would leave
 * out what is still down. What stays without a reading is not waited for.
 */
function isEverythingSeen(
  states: WatchdogState[],
  startedAtMs: number,
  nowMs: number,
): boolean {
  return (
    nowMs - startedAtMs >= FIRST_LOOK_MS + MILLISECONDS_PER_MINUTE ||
    states.every(
      (state) =>
        state.isObserved || (state.mode === "push" && state.status !== "down"),
    )
  );
}

/** Send what the day still owes; `send` says whether a message was taken, `save` keeps the progress. */
export async function sendDailyReport(
  progress: DailyProgress,
  states: WatchdogState[],
  { startedAtMs, nowMs }: { startedAtMs: number; nowMs: number },
  send: (message: string) => Promise<boolean>,
  save: () => Promise<void>,
): Promise<void> {
  const day = dailyMessageDue(nowMs, progress.lastDay);
  if (!day) return;

  if (!isEverythingSeen(states, startedAtMs, nowMs)) return;

  const toldIds = progress.report?.day === day ? progress.report.toldIds : [];
  const lines = stillDownLines(
    states.filter((state) => state.isObserved && !toldIds.includes(state.id)),
    nowMs,
  );
  for (const { message, items } of packLines(lines)) {
    if (!(await send(message))) return;
    toldIds.push(...items.flatMap(({ id }) => id ?? []));
    progress.report = { day, toldIds };
    await save();
  }
  progress.lastDay = day;
  progress.report = null;
}

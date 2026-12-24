// ─── Daily Report ───────────────────────────────────────────
// Once a day: what has been down for over a day, or nothing when nothing
// has. A long list takes several posts; which targets were told of is
// remembered, so a refusal in the middle repeats none of them, and what is
// left is looked at again before each post.

import { MILLISECONDS_PER_MINUTE } from "@rodrigo-barraza/utilities-library";
import {
  dailyMessageDue,
  stillDownPost,
  type Post,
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

/**
 * The next post the day still owes, or null: the rest has to wait, or there
 * is none, which settles the day.
 */
export function nextDailyPost(
  progress: DailyProgress,
  states: WatchdogState[],
  { startedAtMs, nowMs }: { startedAtMs: number; nowMs: number },
): Post | null {
  const day = dailyMessageDue(nowMs, progress.lastDay);
  if (!day || !isEverythingSeen(states, startedAtMs, nowMs)) return null;

  const toldIds = progress.report?.day === day ? progress.report.toldIds : [];
  const next = stillDownPost(
    states.filter((state) => state.isObserved && !toldIds.includes(state.id)),
    nowMs,
  );
  if (!next) {
    progress.lastDay = day;
    progress.report = null;
    return null;
  }
  return {
    message: next.message,
    taken: () => {
      progress.report = { day, toldIds: [...toldIds, ...next.ids] };
    },
  };
}

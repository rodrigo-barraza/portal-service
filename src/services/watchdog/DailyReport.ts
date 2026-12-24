// ─── Daily Report ───────────────────────────────────────────
// Once a day: what has been down for over a day, or nothing when nothing
// has. A long list takes several messages; which of them went out is
// remembered, so a refusal in the middle repeats none of them.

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
  /** A report of which a part went out. Its words stay as they were begun. */
  report: { day: string; messages: string[]; sent: number } | null;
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

  let { report } = progress;
  if (report?.day !== day) {
    if (!isEverythingSeen(states, startedAtMs, nowMs)) return;
    const lines = stillDownLines(
      states.filter((state) => state.isObserved),
      nowMs,
    );
    report = {
      day,
      messages: packLines(lines).map(({ message }) => message),
      sent: 0,
    };
  }

  while (report.sent < report.messages.length) {
    if (!(await send(report.messages[report.sent]))) return;
    report.sent++;
    progress.report = report;
    await save();
  }
  progress.lastDay = day;
  progress.report = null;
}

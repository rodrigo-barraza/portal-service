// ─── Watchdog Messages ──────────────────────────────────────
// The words the watchdog sends, and how they fit Discord. Pure.

import {
  MILLISECONDS_PER_DAY,
  MILLISECONDS_PER_HOUR,
  MILLISECONDS_PER_MINUTE,
  MILLISECONDS_PER_SECOND,
} from "@rodrigo-barraza/utilities-library";
import type { DeviceOutage, WatchdogState } from "./WatchdogState.ts";

// Discord rejects message content over 2000 characters.
const DISCORD_MESSAGE_LIMIT = 2000;
const NAMES_LISTED = 12;
const STILL_DOWN_HEADING = "**Still down** after more than a day:";

const DAILY_TIME_ZONE = "America/Vancouver";
const DAILY_HOUR = 9;
// How late the daily message may still go out, for a service that was down
// at nine or a webhook that refused; later in the day it waits for tomorrow.
const DAILY_LATEST_HOUR = 12;

/** A message that is due, and what to note once the webhook took it. */
export interface Post {
  message: string;
  taken: () => void;
}

/** Join lines into as few messages as fit, keeping which line went where. */
export function packLines<Item extends { line: string }>(
  items: Item[],
  limit: number = DISCORD_MESSAGE_LIMIT,
): Array<{ message: string; items: Item[] }> {
  const messages: Array<{ message: string; items: Item[] }> = [];
  for (const item of items) {
    const line =
      item.line.length > limit
        ? `${item.line.slice(0, limit - 1)}…`
        : item.line;
    const current = messages.at(-1);
    if (current && current.message.length + 1 + line.length <= limit) {
      current.message += `\n${line}`;
      current.items.push(item);
    } else {
      messages.push({ message: line, items: [item] });
    }
  }
  return messages;
}

export function formatDuration(milliseconds: number): string {
  const seconds = Math.round(milliseconds / MILLISECONDS_PER_SECOND);
  if (seconds < 120) return `${seconds}s`;
  const minutes = Math.round(milliseconds / MILLISECONDS_PER_MINUTE);
  if (minutes < 120) return `${minutes}m`;
  const hours = Math.round(milliseconds / MILLISECONDS_PER_HOUR);
  if (hours < 48) return `${hours}h`;
  return `${Math.round(milliseconds / MILLISECONDS_PER_DAY)}d`;
}

function listNames(states: WatchdogState[]): string {
  const names = states.slice(0, NAMES_LISTED).map((state) => state.name);
  const rest = states.length - names.length;
  return rest > 0 ? `${names.join(", ")} and ${rest} more` : names.join(", ");
}

export function downLine(state: WatchdogState): string {
  return `🔴 **${state.name}** is DOWN — ${state.lastReason ?? "health check failing"}`;
}

export function recoveredLine(state: WatchdogState): string {
  return `🟢 **${state.name}** recovered after ${formatDuration(state.recoveredAfterMs ?? 0)}`;
}

export function deviceDownLine(
  deviceName: string,
  failing: WatchdogState[],
  watched: number,
): string {
  return `🔴 **${deviceName}** is in trouble — ${failing.length} of the ${watched} things watched on it failed together: ${listNames(failing)}`;
}

export function deviceBackLine(
  outage: DeviceOutage,
  stillDown: WatchdogState[],
  nowMs: number,
): string {
  const back = `🟢 **${outage.name}** is back after ${formatDuration(nowMs - outage.sinceMs)}`;
  return stillDown.length > 0
    ? `${back}. Still down: ${listNames(stillDown)}`
    : back;
}

/** Today's date in Vancouver when its daily message is due and `lastDay` had the last one, else null. */
export function dailyMessageDue(
  nowMs: number,
  lastDay: string | null,
): string | null {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone: DAILY_TIME_ZONE,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(new Date(nowMs))
      .map((part) => [part.type, part.value]),
  );
  const day = `${parts.year}-${parts.month}-${parts.day}`;
  const hour = Number(parts.hour);
  return hour >= DAILY_HOUR && hour < DAILY_LATEST_HOUR && day !== lastDay
    ? day
    : null;
}

/**
 * As much of what has been down for over a day as one post holds, longest
 * first, and the ids of whom it tells; null when nothing has. Each post has
 * the heading: the next one may be written much later.
 */
export function stillDownPost(
  states: WatchdogState[],
  nowMs: number,
): { message: string; ids: string[] } | null {
  const lasting = states
    .flatMap((state) =>
      state.status === "down" && state.unhealthySinceMs !== null
        ? [{ state, downForMs: nowMs - state.unhealthySinceMs }]
        : [],
    )
    .filter(({ downForMs }) => downForMs > MILLISECONDS_PER_DAY)
    .sort((first, second) => second.downForMs - first.downForMs)
    .map(({ state, downForMs }) => ({
      line: `• **${state.name}** for ${formatDuration(downForMs)} — ${state.lastReason ?? "health check failing"}`,
      id: state.id,
    }));
  const [first] = packLines(
    lasting,
    DISCORD_MESSAGE_LIMIT - STILL_DOWN_HEADING.length - 1,
  );
  return first
    ? {
        message: `${STILL_DOWN_HEADING}\n${first.message}`,
        ids: first.items.map(({ id }) => id),
      }
    : null;
}

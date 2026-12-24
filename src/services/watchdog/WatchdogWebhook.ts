// ─── Watchdog Webhook ───────────────────────────────────────

import { WATCHDOG_DISCORD_WEBHOOK_URL } from "../../config.ts";
import logger from "../../utils/logger.ts";

const SEND_TIMEOUT_MS = 10_000;

/**
 * Left to itself Discord answers before it saved the message, and says
 * nothing when that fails. With `wait` its answer is about the saved message.
 */
export function confirmingUrl(webhookUrl: string): string {
  const url = new URL(webhookUrl);
  url.searchParams.set("wait", "true");
  return url.href;
}

/** Resolves once Discord has the message; without a webhook the log is where alerts go. */
export async function sendToDiscord(
  message: string,
  webhookUrl: string = WATCHDOG_DISCORD_WEBHOOK_URL,
): Promise<void> {
  if (!webhookUrl) {
    logger.warn(`[Watchdog] (no webhook configured) ${message}`);
    return;
  }
  const response = await fetch(confirmingUrl(webhookUrl), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ content: message }),
    signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`webhook HTTP ${response.status}`);
}

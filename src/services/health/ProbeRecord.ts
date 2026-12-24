// ─── Probe Records ──────────────────────────────────────────
// What a registry keeps of an entry's last probe, and how much of it a
// verdict lets through to the response.

import type { HealthVerdict, ServiceStatus } from "../../types.ts";

export type ProbeFields = Pick<
  ServiceStatus,
  "healthy" | "responseTimeMs" | "metadata" | "error" | "checkedAt"
>;

/** A probe's outcome and the address it was about. */
export interface ProbeRecord {
  target: string;
  fields: ProbeFields;
}

/**
 * The probe's fields as the verdict allows them. An answer that turned out
 * not to be the entry's own brings neither its health nor its metadata.
 */
export function probeFieldsFor(
  verdict: HealthVerdict,
  probe: ProbeFields | null,
): ProbeFields {
  const unread = { healthy: false, responseTimeMs: null, metadata: null };
  switch (verdict.status) {
    case "unmonitored":
      return {
        ...unread,
        // The client shows an error with this prefix as "Unchecked"
        error: `Unchecked — ${verdict.statusReason}`,
        checkedAt: null,
      };
    case "unknown":
      return { ...unread, error: verdict.statusReason, checkedAt: null };
    case "healthy":
      return probe!;
    case "down":
      return probe?.healthy
        ? {
            ...unread,
            error: verdict.statusReason,
            checkedAt: probe.checkedAt,
          }
        : probe!;
  }
}

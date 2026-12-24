// ─── Probe Records ──────────────────────────────────────────
// What a registry keeps of an entry's last probe, and how much of it a
// verdict lets through to the response.

import type { HealthVerdict, ServiceStatus } from "../../types.ts";
import {
  judgeHealth,
  type HealthJudgement,
  type HealthSubject,
  type HealthSurroundings,
} from "./HealthVerdict.ts";

export type ProbeFields = Pick<
  ServiceStatus,
  "healthy" | "responseTimeMs" | "metadata" | "error" | "checkedAt"
>;

/** A probe's outcome and the address it was about. */
export interface ProbeRecord {
  target: string;
  fields: ProbeFields;
}

export function failedProbe(error: string): ProbeFields {
  return {
    healthy: false,
    responseTimeMs: null,
    metadata: null,
    error,
    checkedAt: new Date().toISOString(),
  };
}

/**
 * The probe's fields as the verdict allows them. An answer that turned out
 * not to be the entry's own brings neither its health nor its metadata.
 */
function probeFieldsFor(
  { status, statusReason, isAddressTaken }: HealthJudgement,
  probe: ProbeFields | null,
): ProbeFields {
  const unread = { healthy: false, responseTimeMs: null, metadata: null };
  switch (status) {
    case "unmonitored":
      return {
        ...unread,
        // The client shows an error with this prefix as "Unchecked"
        error: `Unchecked — ${statusReason}`,
        checkedAt: null,
      };
    case "unknown":
      return { ...unread, error: statusReason, checkedAt: null };
    case "healthy":
      return probe!;
    case "down":
      return probe!.healthy || isAddressTaken
        ? { ...unread, error: statusReason, checkedAt: probe!.checkedAt }
        : probe!;
  }
}

/** Everything a response says of an entry's health. `target` is the address it has now. */
export function healthFields(
  subject: HealthSubject,
  target: string,
  record: ProbeRecord | undefined,
  surroundings: HealthSurroundings,
): HealthVerdict & ProbeFields {
  // An answer from an address the registry has since changed says nothing
  // about the new one.
  const probe = record?.target === target ? record.fields : null;
  const judgement = judgeHealth(subject, probe, surroundings);
  const { status, statusReason, container } = judgement;
  return {
    status,
    statusReason,
    container,
    ...probeFieldsFor(judgement, probe),
  };
}

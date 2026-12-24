// ─── Probe Records ──────────────────────────────────────────
// What a registry keeps of an entry's last probe, and how much of it a
// verdict lets through to the response. Whose response it was is settled
// when it is taken: the entry whose container comes to run at the address
// later has yet to be asked.

import type { HealthVerdict, ServiceStatus } from "../../types.ts";
import {
  judgeHealth,
  type HealthJudgement,
  type HealthSubject,
  type HealthSurroundings,
  type ResponseOrigin,
} from "./HealthVerdict.ts";

export type ProbeFields = Pick<
  ServiceStatus,
  "healthy" | "responseTimeMs" | "metadata" | "error" | "checkedAt"
>;

/** A probe's outcome, the address it was about and whose it was. */
export interface ProbeRecord {
  target: string;
  fields: ProbeFields;
  origin: ResponseOrigin;
}

/** The record of a probe that has just ended, by the containers read beside it. */
export function recordProbe(
  subject: HealthSubject,
  target: string,
  fields: ProbeFields,
  surroundings: HealthSurroundings,
): ProbeRecord {
  const { origin } = judgeHealth(subject, fields, surroundings);
  return { target, fields, origin };
}

/** Whether nothing says that the entry's container is another one by now. */
export function isSameContainer(
  then: ResponseOrigin,
  now: ResponseOrigin,
): boolean {
  return (
    then.containerId === undefined ||
    now.containerId === undefined ||
    then.containerId === now.containerId
  );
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
 * The probe's fields as the verdict allows them. What isn't known to be the
 * entry's own brings nothing of it: no metadata, no time and no error, for
 * which the verdict's reason stands instead.
 */
function probeFieldsFor(
  { status, statusReason, isOwnResponse }: HealthJudgement,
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
    case "down":
      return isOwnResponse
        ? probe!
        : { ...unread, error: statusReason, checkedAt: probe!.checkedAt };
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
  let probe = record?.target === target ? record.fields : null;
  let judgement = judgeHealth(subject, probe, surroundings);
  // Neither does the response of what was there before. A verdict that takes
  // the address for something else's makes no use of it.
  const { origin } = judgement;
  const isOfNow =
    origin.by === "other" ||
    (record?.origin.by === origin.by && isSameContainer(record.origin, origin));
  if (probe && !isOfNow) {
    probe = null;
    judgement = judgeHealth(subject, null, surroundings);
  }
  const { status, statusReason, container } = judgement;
  return {
    status,
    statusReason,
    container,
    ...probeFieldsFor(judgement, probe),
  };
}

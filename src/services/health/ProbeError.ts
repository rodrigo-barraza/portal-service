// ─── Probe Errors ───────────────────────────────────────────
// A failed probe's error → a short label (kept in `error`) → the words a
// person reads (`statusReason`).

const ERROR_CODE_LABELS: Record<string, string> = {
  ECONNREFUSED: "Connection refused",
  EHOSTUNREACH: "Host unreachable",
  ENETUNREACH: "Network unreachable",
  ECONNRESET: "Connection reset",
  ETIMEDOUT: "Connection timed out",
  ENOTFOUND: "DNS lookup failed",
  EPIPE: "Broken pipe",
};

const LABEL_WORDS: Record<string, string> = {
  Timeout: "it doesn't answer in time",
  "Connection refused": "it refuses connections",
  "Host unreachable": "its machine can't be reached",
  "Network unreachable": "its network can't be reached",
  "Connection reset": "it drops the connection",
  "Connection timed out": "it doesn't answer in time",
  "DNS lookup failed": "its host name can't be found",
};

export function describeProbeError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  if (error.name === "AbortError" || error.name === "TimeoutError")
    return "Timeout";

  // fetch wraps the socket error: TypeError("fetch failed", { cause })
  let current: unknown = error;
  while (current && typeof current === "object" && "cause" in current) {
    const cause = (current as { cause: unknown }).cause;
    if (cause && typeof cause === "object") {
      const causeObject = cause as { code?: string; message?: string };
      if (causeObject.code) {
        return (
          ERROR_CODE_LABELS[causeObject.code] ||
          `${causeObject.code}: ${causeObject.message || error.message}`
        );
      }
    }
    current = cause;
  }

  // Drivers put the code in the text: "connect ECONNREFUSED 10.0.0.1:27017"
  const code = Object.keys(ERROR_CODE_LABELS).find((candidate) =>
    error.message.includes(candidate),
  );
  if (code) return ERROR_CODE_LABELS[code];
  return /\btimed out\b/i.test(error.message) ? "Timeout" : error.message;
}

/** "Connection refused" → "it refuses connections", to end a sentence with. */
export function probeErrorWords(label: string | null): string {
  if (!label) return "its check fails";
  const httpStatus = /^HTTP (\d{3})$/.exec(label);
  if (httpStatus) return `it answers with an error (HTTP ${httpStatus[1]})`;
  return LABEL_WORDS[label] ?? `its check fails (${label})`;
}

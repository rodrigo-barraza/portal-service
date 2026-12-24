// ─── Docker Failures in Plain Words ─────────────────────────
// What a person reads when Docker does not answer. Socket errors carry
// addresses and paths, so they stay in the log.

/** The Engine API's own `{ message }` from an error body, if any. */
export function tryParseDockerError(body: string): string | null {
  try {
    const parsed: unknown = JSON.parse(body);
    const message = (parsed as { message?: unknown } | null)?.message;
    return typeof message === "string" && message ? message : null;
  } catch {
    return null;
  }
}

/** Docker answered, with a status that is not a success. */
export class DockerStatusError extends Error {
  public readonly statusCode: number;
  public readonly dockerMessage: string | null;

  public constructor(statusCode: number, body: string) {
    super(`Docker API returned status ${statusCode}: ${body.slice(0, 200)}`);
    this.name = "DockerStatusError";
    this.statusCode = statusCode;
    this.dockerMessage = tryParseDockerError(body);
  }
}

/** No answer within the time given. */
export class DockerTimeoutError extends Error {
  public constructor(timeoutMilliseconds: number) {
    super(`Docker API timeout after ${timeoutMilliseconds}ms`);
    this.name = "DockerTimeoutError";
  }
}

/** Docker was not asked, for the reason given in plain words. */
export class DockerAwayError extends Error {
  public constructor(reason: string) {
    super(reason);
    this.name = "DockerAwayError";
  }
}

/** The first walk of Docker's disk has not ended yet. */
export class DiskNotMeasuredError extends DockerAwayError {
  public constructor() {
    super("The disk has not been measured yet.");
    this.name = "DiskNotMeasuredError";
  }
}

const SOCKET_ERROR_WORDS: Record<string, string> = {
  ECONNREFUSED: "Docker refused the connection.",
  ECONNRESET: "Docker closed the connection.",
  EPIPE: "Docker closed the connection.",
  ETIMEDOUT: "Docker did not answer in time.",
  EHOSTUNREACH: "The machine cannot be reached.",
  EHOSTDOWN: "The machine cannot be reached.",
  ENETUNREACH: "The machine cannot be reached.",
  ENOTFOUND: "The machine's name is not known.",
  ENOENT: "Docker is not running here: its socket is missing.",
  EACCES: "This service may not use Docker's socket.",
};

export function describeDockerError(error: unknown): string {
  if (error instanceof DockerAwayError) return error.message;
  if (error instanceof DockerTimeoutError) {
    return "Docker did not answer in time.";
  }
  if (error instanceof DockerStatusError) {
    return error.dockerMessage
      ? `Docker answered: ${error.dockerMessage}`
      : `Docker answered with an error (${error.statusCode}).`;
  }
  const code = (error as { code?: unknown } | null)?.code;
  return (
    (typeof code === "string" && SOCKET_ERROR_WORDS[code]) ||
    "Docker could not be read."
  );
}

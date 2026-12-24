import { describe, expect, it } from "vitest";
import { describeProbeError, probeErrorWords } from "../ProbeError.ts";

describe("describeProbeError", () => {
  it("reads the socket error fetch wraps", () => {
    const error = new TypeError("fetch failed", {
      cause: Object.assign(new Error("connect"), { code: "ECONNREFUSED" }),
    });
    expect(describeProbeError(error)).toBe("Connection refused");
  });

  it("reads the code a driver leaves in its message", () => {
    expect(
      describeProbeError(new Error("connect EHOSTUNREACH 10.0.0.1:27017")),
    ).toBe("Host unreachable");
  });

  it("names a deadline", () => {
    expect(
      describeProbeError(new DOMException("aborted", "TimeoutError")),
    ).toBe("Timeout");
  });
});

describe("probeErrorWords", () => {
  it("says it in plain words, and keeps what it can't translate", () => {
    expect(probeErrorWords("Timeout")).toBe("it doesn't answer in time");
    expect(probeErrorWords("HTTP 503")).toBe(
      "it answers with an error (HTTP 503)",
    );
    expect(probeErrorWords("odd")).toBe("its check fails (odd)");
    expect(probeErrorWords(null)).toBe("its check fails");
  });
});

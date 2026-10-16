import { describe, expect, it } from "vitest";
import {
  OutcomeError,
  exitCodes,
  failureFromUnknown,
  processExitCode,
} from "../src/outcome.js";

describe("stable outcome model", () => {
  it("maps symbolic outcomes to documented process codes", () => {
    expect(exitCodes).toMatchObject({
      OK: 0,
      INVALID_INPUT: 2,
      CONFIG_INVALID: 10,
      UNAUTHORIZED: 12,
      STALE: 13,
      BLOCKED: 16,
      UNKNOWN: 19,
      GITHUB_FAILURE: 31,
      OUTPUT_LIMIT: 33,
      INTERNAL: 70,
    });
    const outcome = failureFromUnknown(new OutcomeError("STALE", "moved"));
    expect(processExitCode(outcome)).toBe(13);
    expect(outcome).toEqual({
      ok: false,
      code: "STALE",
      message: "moved",
      retryable: false,
    });
  });
});

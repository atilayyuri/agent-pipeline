export const exitCodes = {
  OK: 0,
  INVALID_INPUT: 2,
  CONFIG_INVALID: 10,
  MALFORMED: 11,
  UNAUTHORIZED: 12,
  STALE: 13,
  DIRTY: 14,
  MOVED: 15,
  BLOCKED: 16,
  NOT_FOUND: 17,
  CONFLICT: 18,
  UNKNOWN: 19,
  TRANSIENT: 20,
  BUILD_PUSH_REQUIRED: 21,
  OPERATE_RECOVER_REQUIRED: 22,
  RATE_LIMITED: 23,
  GIT_FAILURE: 30,
  GITHUB_FAILURE: 31,
  COMMAND_FAILED: 32,
  OUTPUT_LIMIT: 33,
  INTERNAL: 70,
} as const;

export type OutcomeCode = keyof typeof exitCodes;

export interface RetryAttempt {
  operation: string;
  attempt: number;
  delayMs: number;
  code: "TRANSIENT";
}

export interface RetryReport {
  count: number;
  attempts: RetryAttempt[];
}

export interface SuccessOutcome<T = unknown> {
  ok: true;
  code: "OK";
  message: string;
  data?: T;
  retries?: RetryReport;
}

export interface FailureOutcome<T = unknown> {
  ok: false;
  code: Exclude<OutcomeCode, "OK">;
  message: string;
  retryable: boolean;
  data?: T;
  retries?: RetryReport;
}

export type Outcome<T = unknown> = SuccessOutcome<T> | FailureOutcome<T>;

export class OutcomeError<T = unknown> extends Error {
  readonly outcome: FailureOutcome<T>;

  constructor(
    code: FailureOutcome<T>["code"],
    message: string,
    data?: T,
    retryable = code === "TRANSIENT",
  ) {
    super(message);
    this.name = "OutcomeError";
    this.outcome = {
      ok: false,
      code,
      message,
      retryable,
      ...(data === undefined ? {} : { data }),
    };
  }
}

export function success<T>(message: string, data?: T): SuccessOutcome<T> {
  return {
    ok: true,
    code: "OK",
    message,
    ...(data === undefined ? {} : { data }),
  };
}

export function failureFromUnknown(error: unknown): FailureOutcome {
  if (error instanceof OutcomeError) {
    return error.outcome;
  }
  const message =
    error instanceof Error ? error.message : "Unknown internal error";
  return {
    ok: false,
    code: "INTERNAL",
    message,
    retryable: false,
  };
}

export function processExitCode(outcome: Outcome): number {
  return exitCodes[outcome.code];
}

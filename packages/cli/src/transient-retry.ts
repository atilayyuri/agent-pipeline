import { AsyncLocalStorage } from "node:async_hooks";
import { setTimeout } from "node:timers/promises";
import { OutcomeError, type Outcome, type RetryAttempt } from "./outcome.js";

export const transientAttemptLimit = 3;
const attempts = new AsyncLocalStorage<RetryAttempt[]>();
const exhausted = new WeakSet<OutcomeError>();

export async function retryTransient<T>(
  operation: string,
  action: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    if (signal?.aborted)
      throw new OutcomeError("COMMAND_FAILED", "Retry was cancelled");
    try {
      return await action();
    } catch (error) {
      if (
        !(error instanceof OutcomeError) ||
        error.outcome.code !== "TRANSIENT" ||
        !error.outcome.retryable ||
        exhausted.has(error)
      )
        throw error;
      if (attempt >= transientAttemptLimit) {
        exhausted.add(error);
        throw error;
      }
      const delayMs = 250 * 2 ** (attempt - 1);
      attempts.getStore()?.push({
        operation,
        attempt: attempt + 1,
        delayMs,
        code: "TRANSIENT",
      });
      try {
        await setTimeout(delayMs, undefined, { signal });
      } catch (cancelled) {
        if (!signal?.aborted) throw cancelled;
        throw new OutcomeError("COMMAND_FAILED", "Retry was cancelled");
      }
    }
  }
}

export async function withRetryReporting<T extends Outcome>(
  action: () => Promise<T>,
): Promise<T> {
  if (attempts.getStore() !== undefined) return await action();
  return await attempts.run([], async () => {
    const report = () => {
      const entries = [...attempts.getStore()!];
      return { count: entries.length, attempts: entries };
    };
    try {
      const outcome = await action();
      return { ...outcome, retries: report() };
    } catch (error) {
      if (error instanceof OutcomeError) error.outcome.retries = report();
      throw error;
    }
  });
}

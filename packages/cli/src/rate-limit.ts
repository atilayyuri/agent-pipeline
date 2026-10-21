import { setTimeout } from "node:timers/promises";
import { OutcomeError } from "./outcome.js";

export interface RateLimit {
  resetAt: string | null;
}

const responseHeaders =
  /(^|[\n[,])HTTP\/[\d.]+[ \t]+\d{3}[^\r\n]*\r?\n(?:[^\r\n]+\r?\n)*\r?\n/g;

export function stripResponseHeaders(text: string): string {
  return text.replace(responseHeaders, "$1");
}

export function gitHubRateLimit(
  detail: string,
  response = "",
  now = Date.now(),
): RateLimit | undefined {
  const headers = [...response.matchAll(responseHeaders)].at(-1)?.[0] ?? "";
  const status = /HTTP\/[\d.]+[ \t]+(\d{3})/.exec(headers)?.[1];
  if (
    status === "401" ||
    status === "404" ||
    /\b401\b|\b404\b|bad credentials|authentication failed/i.test(detail)
  )
    return undefined;
  const header = (name: string) =>
    new RegExp(`^${name}:[ \\t]*([^\\r\\n]+)`, "im").exec(headers)?.[1]?.trim();
  if (
    !/\brate[ -]limit|secondary rate|abuse detection|\bHTTP[ \t]+429\b/i.test(
      detail,
    ) &&
    status !== "429" &&
    !(
      status === "403" &&
      (header("x-ratelimit-remaining") === "0" ||
        header("retry-after") !== undefined)
    )
  )
    return undefined;
  const reset = header("x-ratelimit-reset");
  const after = header("retry-after");
  const times: number[] = [];
  if (reset !== undefined && /^\d+$/.test(reset))
    times.push(Number(reset) * 1000);
  if (after !== undefined) {
    if (/^\d+$/.test(after)) times.push(now + Number(after) * 1000);
    else times.push(Date.parse(after));
  }
  const valid = times.filter(
    (time) => Number.isFinite(time) && Math.abs(time) <= 8.64e15,
  );
  return {
    resetAt:
      valid.length === 0 ? null : new Date(Math.max(...valid)).toISOString(),
  };
}

export function rateLimitFromError(error: unknown): RateLimit | undefined {
  if (!(error instanceof OutcomeError) || error.outcome.code !== "RATE_LIMITED")
    return undefined;
  const data: unknown = error.outcome.data;
  return {
    resetAt:
      typeof data === "object" &&
      data !== null &&
      "resetAt" in data &&
      typeof data.resetAt === "string" &&
      Number.isFinite(Date.parse(data.resetAt))
        ? data.resetAt
        : null,
  };
}

// Cleanup must outlive the worker deadline so its reservation and claim can
// be settled after GitHub's hourly window resets.
export async function retryRateLimitedCleanup<T>(
  action: () => Promise<T>,
): Promise<T> {
  const deadline = Date.now() + 65 * 60_000;
  for (;;) {
    try {
      return await action();
    } catch (error) {
      const limit = rateLimitFromError(error);
      if (limit === undefined) throw error;
      const now = Date.now();
      const delay =
        limit.resetAt === null
          ? 60_000
          : Math.max(1000, Date.parse(limit.resetAt) - now + 1000);
      if (now + delay > deadline) throw error;
      await setTimeout(delay);
    }
  }
}

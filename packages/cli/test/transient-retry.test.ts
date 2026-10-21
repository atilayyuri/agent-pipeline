import { describe, expect, it, vi } from "vitest";
import { GitHubAdapter } from "../src/github.js";
import { OutcomeError, success } from "../src/outcome.js";
import { FakeProcessRunner } from "../src/process.js";
import { retryTransient, withRetryReporting } from "../src/transient-retry.js";
import { result } from "./helpers.js";

describe("bounded transient retries", () => {
  it.each([
    "TLS handshake timeout",
    "connection reset",
    "HTTP 503: service unavailable",
  ])("retries a GitHub read twice after %s", async (detail) => {
    const runner = new FakeProcessRunner([
      result("", 1, detail),
      result("", 1, detail),
      result('{"login":"builder"}'),
    ]);
    const outcome = await withRetryReporting(async () =>
      success(
        "read",
        await new GitHubAdapter(runner, "owner/repo", ".").currentActor(),
      ),
    );
    expect(outcome.data).toBe("builder");
    expect(outcome.retries).toEqual({
      count: 2,
      attempts: [
        {
          operation: "GitHub read",
          attempt: 2,
          delayMs: 250,
          code: "TRANSIENT",
        },
        {
          operation: "GitHub read",
          attempt: 3,
          delayMs: 500,
          code: "TRANSIENT",
        },
      ],
    });
    expect(runner.requests).toHaveLength(3);
  });

  it("returns TRANSIENT and retry evidence after exactly three failed reads", async () => {
    const runner = new FakeProcessRunner(
      Array.from({ length: 3 }, () => result("", 1, "connection reset")),
    );
    await expect(
      withRetryReporting(async () =>
        success(
          "read",
          await new GitHubAdapter(runner, "owner/repo", ".").currentActor(),
        ),
      ),
    ).rejects.toMatchObject({
      outcome: { code: "TRANSIENT", retryable: true, retries: { count: 2 } },
    });

    it.each([
      "HTTP 403: API rate limit exceeded",
      "HTTP 403: secondary rate limit exceeded",
      "HTTP 429: too many requests",
    ])("does not use transient retries for %s", async (detail) => {
      const runner = new FakeProcessRunner([result("", 1, detail)]);
      await expect(
        withRetryReporting(async () =>
          success(
            "read",
            await new GitHubAdapter(runner, "owner/repo", ".").currentActor(),
          ),
        ),
      ).rejects.toMatchObject({
        outcome: {
          code: "RATE_LIMITED",
          retryable: false,
          data: { resetAt: null },
          retries: { count: 0 },
        },
      });
      expect(runner.requests).toHaveLength(1);
    });
    expect(runner.requests).toHaveLength(3);
  });

  it.each([
    { response: result("", 1, "HTTP 401: timeout"), code: "UNAUTHORIZED" },
    {
      response: result("", 1, "HTTP 403: forbidden; timeout"),
      code: "UNAUTHORIZED",
    },
    { response: result("", 1, "HTTP 404: timeout"), code: "NOT_FOUND" },
    { response: result("not JSON"), code: "MALFORMED" },
    { response: result("", 1, "validation failed"), code: "GITHUB_FAILURE" },
  ])("does not retry $code", async ({ response, code }) => {
    const runner = new FakeProcessRunner([response]);
    await expect(
      new GitHubAdapter(runner, "owner/repo", ".").currentActor(),
    ).rejects.toMatchObject({ outcome: { code } });
    expect(runner.requests).toHaveLength(1);
  });

  it("does not replay an ambiguous comment creation", async () => {
    const runner = new FakeProcessRunner([result("", 1, "connection reset")]);
    await expect(
      withRetryReporting(async () =>
        success(
          "posted",
          await new GitHubAdapter(runner, "owner/repo", ".").postComment(
            9,
            "body",
          ),
        ),
      ),
    ).rejects.toMatchObject({
      outcome: { code: "UNKNOWN", retries: { count: 0 } },
    });
    expect(runner.requests).toHaveLength(1);
  });

  it("does not multiply the retry bound across nested read helpers", async () => {
    const action = vi.fn(() =>
      Promise.reject(new OutcomeError("TRANSIENT", "offline")),
    );
    await expect(
      retryTransient("outer", () => retryTransient("inner", action)),
    ).rejects.toMatchObject({ outcome: { code: "TRANSIENT" } });
    expect(action).toHaveBeenCalledTimes(3);
  });

  it("cancels backoff without making another attempt", async () => {
    const controller = new AbortController();
    const action = vi.fn(() => {
      controller.abort();
      return Promise.reject(new OutcomeError("TRANSIENT", "offline"));
    });
    await expect(
      retryTransient("read", action, controller.signal),
    ).rejects.toMatchObject({ outcome: { code: "COMMAND_FAILED" } });
    expect(action).toHaveBeenCalledTimes(1);
  });

  it("keeps concurrent verb retry evidence isolated", async () => {
    const [retried, clean] = await Promise.all([
      withRetryReporting(async () => {
        let calls = 0;
        await retryTransient("read", () =>
          ++calls === 1
            ? Promise.reject(new OutcomeError("TRANSIENT", "offline"))
            : Promise.resolve(),
        );
        return success("retried");
      }),
      withRetryReporting(() => Promise.resolve(success("clean"))),
    ]);
    expect(retried.retries?.count).toBe(1);
    expect(clean.retries?.count).toBe(0);
  });
});

import { setTimeout } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GitHubAdapter } from "../src/github.js";
import { executeCommand } from "../src/commands.js";
import { OutcomeError } from "../src/outcome.js";
import { FakeProcessRunner } from "../src/process.js";
import {
  gitHubRateLimit,
  retryRateLimitedCleanup,
  stripResponseHeaders,
} from "../src/rate-limit.js";
import {
  resolveRoleCredential,
  validateRoleCredential,
} from "../src/credentials.js";
import { result, RoutingRunner } from "./helpers.js";

vi.mock("node:timers/promises", () => ({ setTimeout: vi.fn() }));

const now = Date.parse("2026-10-21T13:27:00Z");
const resetAt = "2026-10-21T13:32:00.000Z";
const reset = Date.parse(resetAt) / 1000;
const response = (status: number, headers: string, body = "{}") =>
  `HTTP/2.0 ${status}\r\n${headers}\r\n\r\n${body}`;

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe("GitHub rate-limit outcomes", () => {
  it.each([
    {
      status: 403,
      headers: `X-RateLimit-Remaining: 0\r\nX-RateLimit-Reset: ${reset}`,
      detail: "gh: API rate limit exceeded (HTTP 403)",
      expected: resetAt,
    },
    {
      status: 403,
      headers: "Retry-After: 120",
      detail: "gh: secondary rate limit (HTTP 403)",
      expected: "2026-10-21T13:29:00.000Z",
    },
    {
      status: 429,
      headers: "Retry-After: Wed, 21 Oct 2026 13:32:00 GMT",
      detail: "too many requests",
      expected: resetAt,
    },
    {
      status: 403,
      headers: "X-RateLimit-Remaining: 0",
      detail: "Forbidden",
      expected: null,
    },
    {
      status: 429,
      headers: "Retry-After: invalid\r\nX-RateLimit-Reset: 9e999",
      detail: "",
      expected: null,
    },
  ])(
    "reads a $status response without retrying",
    async ({ status, headers, detail, expected }) => {
      vi.spyOn(Date, "now").mockReturnValue(now);
      const runner = new FakeProcessRunner([
        result(response(status, headers), 1, detail),
      ]);
      await expect(
        new GitHubAdapter(runner, "owner/repo", ".").currentActor(),
      ).rejects.toMatchObject({
        outcome: {
          code: "RATE_LIMITED",
          retryable: false,
          data: { resetAt: expected },
        },
      });
      expect(runner.requests).toHaveLength(1);
      expect(runner.requests[0]?.args).toEqual(["api", "user", "--include"]);
      expect(setTimeout).not.toHaveBeenCalled();
    },
  );

  it("uses the later reset when both headers are present", () => {
    expect(
      gitHubRateLimit(
        "rate limit",
        response(403, `Retry-After: 60\r\nX-RateLimit-Reset: ${reset}`),
        now,
      ),
    ).toEqual({ resetAt });
  });

  it("recognizes an explicit HTTP 429 error without response headers", async () => {
    const runner = new FakeProcessRunner([
      result("", 1, "gh: Too Many Requests (HTTP 429)"),
    ]);
    await expect(
      new GitHubAdapter(runner, "owner/repo", ".").currentActor(),
    ).rejects.toMatchObject({
      outcome: {
        code: "RATE_LIMITED",
        retryable: false,
        data: { resetAt: null },
      },
    });
    expect(runner.requests).toHaveLength(1);
    expect(setTimeout).not.toHaveBeenCalled();
  });

  it.each(["context deadline exceeded", "read: connection reset by peer"])(
    "preserves transient reads and ambiguous writes for issue 429: %s",
    async (failure) => {
      const readDetail = `Get "https://api.github.com/repos/owner/repo/issues/429": ${failure}`;
      expect(gitHubRateLimit(readDetail)).toBeUndefined();
      const readRunner = new FakeProcessRunner(
        Array.from({ length: 3 }, () => result("", 1, readDetail)),
      );
      await expect(
        new GitHubAdapter(readRunner, "owner/repo", ".").getIssue(429),
      ).rejects.toMatchObject({
        outcome: { code: "TRANSIENT", retryable: true },
      });
      expect(readRunner.requests).toHaveLength(3);
      expect(setTimeout).toHaveBeenNthCalledWith(1, 250, undefined, {
        signal: undefined,
      });
      expect(setTimeout).toHaveBeenNthCalledWith(2, 500, undefined, {
        signal: undefined,
      });

      const writeDetail = `Post "https://api.github.com/repos/owner/repo/issues/429/comments": ${failure}`;
      expect(gitHubRateLimit(writeDetail)).toBeUndefined();
      const writeRunner = new FakeProcessRunner([result("", 1, writeDetail)]);
      await expect(
        new GitHubAdapter(writeRunner, "owner/repo", ".").postComment(
          429,
          "body",
        ),
      ).rejects.toMatchObject({
        outcome: {
          code: "UNKNOWN",
          retryable: false,
          data: { cause: { code: "TRANSIENT", retryable: true } },
        },
      });
      expect(writeRunner.requests).toHaveLength(1);
      expect(setTimeout).toHaveBeenCalledTimes(2);
    },
  );

  it.each([401, 404])("does not turn HTTP %s into a rate limit", (status) => {
    expect(
      gitHubRateLimit(
        "rate limit",
        response(status, `X-RateLimit-Reset: ${reset}`),
        now,
      ),
    ).toBeUndefined();
  });

  it("preserves JSON and strips headers from every paginated response", async () => {
    const page = (name: string) =>
      response(200, "Content-Type: application/json", `[{"name":"${name}"}]`);
    const text = `[${page("first")},${page("second")}]`;
    expect(JSON.parse(stripResponseHeaders(text))).toEqual([
      [{ name: "first" }],
      [{ name: "second" }],
    ]);
    const github = new GitHubAdapter(
      new FakeProcessRunner([result(text)]),
      "owner/repo",
      ".",
    );
    expect(await github.listRepositoryLabels()).toEqual(["first", "second"]);
  });

  it("uses the last page's headers when pagination hits a rate limit", () => {
    expect(
      gitHubRateLimit(
        "rate limit",
        `[${response(200, "X-RateLimit-Remaining: 1")},${response(
          403,
          `X-RateLimit-Remaining: 0\r\nX-RateLimit-Reset: ${reset}`,
        )}`,
        now,
      ),
    ).toEqual({ resetAt });
  });

  it("does not hide a rate-limited mutation behind UNKNOWN", async () => {
    const runner = new FakeProcessRunner([
      result(
        response(403, `X-RateLimit-Reset: ${reset}`),
        1,
        "API rate limit exceeded",
      ),
    ]);
    await expect(
      new GitHubAdapter(runner, "owner/repo", ".").postComment(9, "body"),
    ).rejects.toMatchObject({
      outcome: { code: "RATE_LIMITED", data: { resetAt } },
    });
    expect(runner.requests).toHaveLength(1);
  });

  it("preserves the selected identity when its verification is rate limited", async () => {
    const credential = resolveRoleCredential(
      "builder",
      {
        schemaVersion: 1,
        orchestrator: "human",
        projects: [],
        credentials: {
          builder: { actor: "builder", tokenEnv: "BUILDER_TOKEN" },
        },
      },
      { BUILDER_TOKEN: "dummy-builder-token" },
    );
    const runner = new FakeProcessRunner([
      result(
        response(403, `X-RateLimit-Reset: ${reset}`),
        1,
        "API rate limit exceeded",
      ),
    ]);
    await expect(
      validateRoleCredential(runner, credential, "."),
    ).rejects.toMatchObject({
      outcome: { code: "RATE_LIMITED", data: { resetAt } },
    });
    expect(runner.requests).toHaveLength(1);
    expect(runner.requests[0]?.env?.GH_TOKEN).toBe("dummy-builder-token");
  });

  it.each(["--issue", "--pr"])(
    "keeps %s routing rate limits distinct from operator gates",
    async (target) => {
      const runner = new RoutingRunner((request) =>
        request.command === "git"
          ? result("https://github.com/owner/repo.git")
          : result(
              response(403, `X-RateLimit-Reset: ${reset}`),
              1,
              "API rate limit exceeded",
            ),
      );
      await expect(
        executeCommand(["operate", "next-state", target, "9"], {
          cwd: ".",
          runner,
        }),
      ).rejects.toMatchObject({
        outcome: {
          code: "RATE_LIMITED",
          data: {
            phase: "waiting",
            next: null,
            stop: "rate-limited",
            resetAt,
          },
          retries: { count: 0 },
        },
      });
      expect(
        runner.requests.filter((request) => request.command === "gh"),
      ).toHaveLength(1);
    },
  );
});

describe("bounded rate-limited cleanup", () => {
  it.each([
    { resetAt, delay: 301_000 },
    { resetAt: null, delay: 60_000 },
    { resetAt: "2026-10-21T13:26:00Z", delay: 1000 },
  ])(
    "waits $delay ms before cleanup, not a transient backoff",
    async (limit) => {
      vi.spyOn(Date, "now").mockReturnValue(now);
      const action = vi
        .fn()
        .mockRejectedValueOnce(
          new OutcomeError("RATE_LIMITED", "limited", limit),
        )
        .mockResolvedValueOnce("settled");
      await expect(retryRateLimitedCleanup(action)).resolves.toBe("settled");
      expect(action).toHaveBeenCalledTimes(2);
      expect(setTimeout).toHaveBeenCalledExactlyOnceWith(limit.delay);
    },
  );

  it("does not wait beyond the 65-minute cleanup bound", async () => {
    vi.spyOn(Date, "now").mockReturnValue(now);
    const error = new OutcomeError("RATE_LIMITED", "limited", {
      resetAt: new Date(now + 66 * 60_000).toISOString(),
    });
    const action = vi.fn().mockRejectedValue(error);
    await expect(retryRateLimitedCleanup(action)).rejects.toBe(error);
    expect(action).toHaveBeenCalledTimes(1);
    expect(setTimeout).not.toHaveBeenCalled();
  });

  it("does not retry unrelated or ambiguous cleanup failures", async () => {
    const error = new OutcomeError("UNKNOWN", "write result unknown");
    const action = vi.fn().mockRejectedValue(error);
    await expect(retryRateLimitedCleanup(action)).rejects.toBe(error);
    expect(action).toHaveBeenCalledTimes(1);
    expect(setTimeout).not.toHaveBeenCalled();
  });
});

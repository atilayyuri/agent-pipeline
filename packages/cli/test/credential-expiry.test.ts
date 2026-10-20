import { describe, expect, it } from "vitest";
import {
  credentialExpirationReport,
  readCredentialExpiration,
  type CredentialExpiration,
} from "../src/credential-expiry.js";
import { resolveRoleCredential } from "../src/credentials.js";
import { OutcomeError } from "../src/outcome.js";
import { FakeProcessRunner } from "../src/process.js";
import { absent, present, unreadable } from "../src/reading.js";
import { UserConfigSchema } from "../src/user-config.js";
import { result } from "./helpers.js";

const token = "dummy-expiry-credential-secret";
const credential = resolveRoleCredential(
  "builder",
  UserConfigSchema.parse({
    schemaVersion: 1,
    orchestrator: "human",
    credentials: {
      builder: { actor: "builder", tokenEnv: "BUILDER_TOKEN" },
    },
  }),
  { PATH: "/fixture/tools", HOME: "/fixture/home", BUILDER_TOKEN: token },
);

describe("read-only GitHub credential expiry", () => {
  it.each([
    {
      name: "a dated, case-insensitive header",
      response:
        "HTTP/2.0 200 OK\r\nGitHub-Authentication-Token-Expiration: 2026-12-09 15:00:45 UTC\r\nContent-Type: application/json\r\n\r\n{}",
      expiry: present("2026-12-09T15:00:45.000Z"),
    },
    {
      name: "a successful response without expiry",
      response: "HTTP/2.0 200 OK\nContent-Type: application/json\n\n{}",
      expiry: absent("GitHub reports no token expiry"),
    },
    {
      name: "an invalid expiry date",
      response:
        "HTTP/2.0 200 OK\nGithub-Authentication-Token-Expiration: tomorrow\n\n{}",
      expiry: unreadable("GitHub returned an invalid token expiry date"),
    },
    {
      name: "an impossible calendar date",
      response:
        "HTTP/2.0 200 OK\nGithub-Authentication-Token-Expiration: 2026-02-30 15:00:45 UTC\n\n{}",
      expiry: unreadable("GitHub returned an invalid token expiry date"),
    },
    {
      name: "an empty expiry header",
      response:
        "HTTP/2.0 200 OK\nGithub-Authentication-Token-Expiration:\n\n{}",
      expiry: unreadable("GitHub returned an invalid token expiry date"),
    },
    {
      name: "duplicate expiry headers",
      response:
        "HTTP/2.0 200 OK\nGithub-Authentication-Token-Expiration: 2026-12-09 15:00:45 UTC\nGithub-Authentication-Token-Expiration: 2026-12-10 15:00:45 UTC\n\n{}",
      expiry: unreadable("GitHub returned conflicting token expiry headers"),
    },
    {
      name: "a missing HTTP status",
      response: "{}\n\n",
      expiry: unreadable("GitHub returned an invalid HTTP status line"),
    },
    {
      name: "truncated headers",
      response: "HTTP/2.0 200 OK\nContent-Type: application/json",
      expiry: unreadable("GitHub did not return a complete HTTP header block"),
    },
    {
      name: "a failed HTTP response without expiry",
      response:
        "HTTP/2.0 401 Unauthorized\nContent-Type: application/json\n\n{}",
      expiry: unreadable(
        "GitHub did not return a successful token expiry response",
      ),
    },
    {
      name: "an expiry-looking string in the body",
      response:
        "HTTP/2.0 200 OK\nContent-Type: text/plain\n\nGithub-Authentication-Token-Expiration: 2026-12-09 15:00:45 UTC",
      expiry: absent("GitHub reports no token expiry"),
    },
  ])("reports $name", async ({ response, expiry }) => {
    const runner = new FakeProcessRunner([result(response)]);
    expect(
      await readCredentialExpiration(runner, credential, "/fixture"),
    ).toEqual(expiry);
    expect(runner.requests).toHaveLength(1);
    expect(runner.requests[0]).toMatchObject({
      command: "gh",
      args: ["api", "--include", "user"],
      githubAuth: true,
      env: { GH_TOKEN: token, PATH: "/fixture/tools", HOME: "/fixture/home" },
    });
    expect(JSON.stringify(runner.requests[0]?.args)).not.toContain(token);
  });

  it("retains an expired date even when authentication fails", async () => {
    const runner = new FakeProcessRunner([
      result(
        "HTTP/2.0 401 Unauthorized\nGithub-Authentication-Token-Expiration: 2026-12-09 15:00:45 UTC\n\n{}",
        1,
        `Bad credentials: ${token}`,
      ),
    ]);
    expect(
      await readCredentialExpiration(runner, credential, "/fixture"),
    ).toEqual(present("2026-12-09T15:00:45.000Z"));
  });

  it.each([
    result("", 1, `Bad credentials: ${token}`),
    { ...result(""), timedOut: true },
    { ...result(""), signal: "SIGTERM" as const },
    new OutcomeError("OUTPUT_LIMIT", token),
    new Error(token),
  ])(
    "reports process failure as unreadable without exposing the token",
    async (response) => {
      const runner = new FakeProcessRunner([
        response instanceof Error
          ? () => {
              throw response;
            }
          : response,
      ]);
      const expiry = await readCredentialExpiration(
        runner,
        credential,
        "/fixture",
      );
      expect(expiry.state).toBe("unreadable");
      expect(JSON.stringify(expiry)).not.toContain(token);
    },
  );
});

describe("credential expiry warnings", () => {
  const now = new Date("2026-10-20T12:00:00.000Z");
  it.each([
    { offset: 30 * 86_400_000 + 1, warning: false, expired: false },
    { offset: 30 * 86_400_000, warning: true, expired: false },
    { offset: 1, warning: true, expired: false },
    { offset: 0, warning: true, expired: true },
    { offset: -1, warning: true, expired: true },
  ])(
    "checks the exact 30-day and expiry boundaries: $offset ms",
    ({ offset, warning, expired }) => {
      const entries: CredentialExpiration[] = [
        {
          roles: ["builder"],
          actor: "builder",
          expiry: present(new Date(now.getTime() + offset).toISOString()),
        },
      ];
      const report = credentialExpirationReport(entries, now);
      expect(report.credentialExpirations).toEqual(entries);
      expect(report.warnings).toHaveLength(warning ? 1 : 0);
      expect(report.expired).toBe(expired);
      if (warning)
        expect(report.warnings[0]).toContain(
          expired ? "expired at" : "expires within 30 days",
        );
    },
  );

  it("warns about unreadable expiry without treating it as absent or expired", () => {
    const report = credentialExpirationReport(
      [
        {
          roles: ["builder"],
          actor: "builder",
          expiry: unreadable("request failed"),
        },
        { roles: ["reviewer"], actor: "reviewer", expiry: absent("no expiry") },
      ],
      now,
    );
    expect(report.expired).toBe(false);
    expect(report.warnings).toEqual([
      "builder credential for builder: expiry is unreadable (request failed).",
    ]);
  });
});

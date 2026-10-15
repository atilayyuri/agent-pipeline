import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  BuildRecordSchema,
  VerificationEvidenceSchema,
  decodeArtifact,
} from "../src/artifacts.js";
import {
  assertPullRequestContract,
  deviationsFrom,
  pullRequestBody,
} from "../src/commands.js";
import { OutcomeError } from "../src/outcome.js";

const baseSha = "b".repeat(40);
const headSha = "a".repeat(40);
const evidence = VerificationEvidenceSchema.parse({
  version: 2,
  kind: "verification",
  sha: headSha,
  issue: 9,
  actor: "builder",
  role: "builder",
  policySha: baseSha,
  configDigest: "c".repeat(64),
  commands: [
    {
      name: "validate",
      argv: ["pnpm", "validate"],
      exitCode: 0,
      durationMs: 10,
      outputDigest: "d".repeat(64),
    },
  ],
  createdAt: "2026-01-01T00:00:00.000Z",
  digest: "e".repeat(64),
});
const build = BuildRecordSchema.parse({
  version: 1,
  kind: "build-record",
  issue: 9,
  sha: headSha,
  claimant: "builder",
  builder: "builder",
  laneNonce: "11111111-1111-4111-8111-111111111111",
  claimTokenNonce: "22222222-2222-4222-8222-222222222222",
  policySha: baseSha,
  configDigest: "c".repeat(64),
  evidenceDigest: evidence.digest,
  createdAt: "2026-01-01T00:00:00.000Z",
});

function body(summary: string, deviations: string): string {
  return pullRequestBody({
    issue: 9,
    summary,
    deviations,
    evidence,
    baseSha,
    build,
  });
}

// Runs the policy script that target repositories install, unchanged, so the
// body `build open-pr` writes is checked against the real gate.
const policyScript = (() => {
  const workflow = readFileSync(
    path.resolve(
      import.meta.dirname,
      "../../../.github/workflows/reusable-pr-policy.yml",
    ),
    "utf8",
  );
  const match = /python3 - <<'PY'\n([\s\S]*?)\n\s*PY\n/.exec(workflow);
  if (!match?.[1]) throw new Error("PR policy script not found");
  return match[1].replace(/^ {10}/gm, "");
})();

function policy(title: string, prBody: string) {
  const run = spawnSync("python3", ["-c", policyScript], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      PR_TITLE: title,
      PR_BODY: prBody,
      PR_DRAFT: "false",
      ALLOW_DRAFTS: "false",
      REQUIRE_ISSUE_REFERENCE: "true",
    },
  });
  return { status: run.status, stderr: run.stderr.trim() };
}

function failure(run: () => void): string | undefined {
  try {
    run();
  } catch (error) {
    return error instanceof OutcomeError ? error.outcome.code : "UNEXPECTED";
  }
  return undefined;
}

describe("pull request body", () => {
  it("passes the installed PR policy with no deviations", () => {
    expect(
      policy("fix(cli): change the file", body("Changed the file.", "None.")),
    ).toEqual({ status: 0, stderr: "" });
  });

  it("passes the installed PR policy with declared deviations", () => {
    const deviations =
      "- Used a stream.\n  Reason: the file can be large.\n  Impact: none for callers.";
    expect(
      policy("feat: stream the file", body("Streamed it.", deviations)),
    ).toEqual({ status: 0, stderr: "" });
  });

  it("keeps builder headings and comments from breaking the section layout", () => {
    const composed = body(
      "## Summary\n\nDid it.\n\n## Notes\n\n<!-- hidden -->\nmore",
      "None.",
    );
    expect(policy("fix: keep the layout", composed)).toEqual({
      status: 0,
      stderr: "",
    });
    expect(composed).toContain("### Notes");
    expect(composed).toContain("&lt;!-- hidden -->");
  });

  it("lists an epic's children inside the issue contract and passes the installed PR policy", () => {
    const composed = pullRequestBody({
      issue: 9,
      summary: "Assembles the epic.",
      deviations: "None.",
      evidence,
      baseSha,
      build,
      epicChildren: [
        {
          issue: 10,
          taskId: "first",
          range: { baseSha, headSha, contentDigest: "d".repeat(64) },
        },
      ],
    });
    expect(policy("feat: assemble the epic", composed)).toEqual({
      status: 0,
      stderr: "",
    });
    expect(composed).toContain(
      `## Issue contract\n\nCloses #9\nCloses #10\n\n### Epic children\n\n- #10 (task \`first\`): \`${baseSha}..${headSha}\` content \`${"d".repeat(64)}\``,
    );
  });

  it("names the issue, the verification commands, and the review range", () => {
    const composed = body("Changed the file.", "None.");
    expect(composed).toContain("## Issue contract\n\nCloses #9");
    expect(composed).toContain("- `validate`: `pnpm validate`");
    expect(composed).toContain(`\`${baseSha}..${headSha}\``);
    expect(decodeArtifact(composed, "build-record")).toEqual(build);
  });

  it("still yields the disclosure the reviewer reads", () => {
    expect(deviationsFrom(body("Changed it.", "None."))).toBe("None.");
    const deviations = "- Used a stream.\n  Reason: size.\n  Impact: none.";
    expect(deviationsFrom(body("Changed it.", deviations))).toBe(deviations);
  });

  it("demotes tab, indented, and empty level-two headings in builder text", () => {
    const summary = "##\tDeviations\n\nNone.\n\n   ## Notes\n\n##\n\n#### Kept";
    const deviations = "- Used a stream.\n  Reason: size.\n  Impact: none.";
    const composed = body(summary, deviations);
    expect(deviationsFrom(composed)).toBe(deviations);
    expect(composed).toContain("###\tDeviations");
    expect(composed).toContain("   ### Notes");
    expect(composed).toContain("\n###\n");
    expect(composed).toContain("#### Kept");
    expect(policy("fix: demote headings", composed)).toEqual({
      status: 0,
      stderr: "",
    });
  });
});

describe("pull request contract", () => {
  const valid = ["fix(cli): change the file", "Did it.", "None."] as const;

  it("accepts a conventional title and a well-formed disclosure", () => {
    expect(() => assertPullRequestContract(...valid)).not.toThrow();
    expect(() =>
      assertPullRequestContract(
        "refactor!: drop the old flag",
        "Did it.",
        "- Dropped it.\n  Reason: unused.\n  Impact: callers must stop passing it.",
      ),
    ).not.toThrow();
  });

  it.each([
    "Change the file",
    "fix: ab",
    "Fix(cli): change the file",
    "fix(CLI): change the file",
    "feature: change the file",
  ])("rejects the title %j the policy would reject", (title) => {
    expect(policy(title, body("Did it.", "None.")).status).not.toBe(0);
    expect(
      failure(() => assertPullRequestContract(title, "Did it.", "None.")),
    ).toBe("INVALID_INPUT");
  });

  it.each([
    "None. The operator wrote it.",
    "Used a stream.",
    "- Used a stream.",
    "- Used a stream.\n  Reason: size.",
    "- Used a stream.\n  Impact: none.",
  ])("rejects the disclosure %j the policy would reject", (deviations) => {
    expect(policy(valid[0], body("Did it.", deviations)).status).not.toBe(0);
    expect(
      failure(() => assertPullRequestContract(valid[0], "Did it.", deviations)),
    ).toBe("INVALID_INPUT");
  });

  it("rejects an empty body", () => {
    expect(
      failure(() => assertPullRequestContract(valid[0], " \n", "None.")),
    ).toBe("INVALID_INPUT");
  });
});

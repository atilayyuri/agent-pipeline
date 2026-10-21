import { describe, expect, it } from "vitest";
import {
  BuildCiFindingsSchema,
  CI_STEP_LOG_BYTE_CAP,
  readBuildCiFindings,
} from "../src/ci-findings.js";
import { GitHubAdapter } from "../src/github.js";
import { OutcomeError } from "../src/outcome.js";
import { result, RoutingRunner } from "./helpers.js";

const headSha = "a".repeat(40);
const runId = 77;
const check = {
  id: 1,
  name: "Validate",
  status: "completed",
  conclusion: "failure",
  details_url: `https://github.com/owner/repo/actions/runs/${runId}/job/91`,
};
const run = {
  databaseId: runId,
  headSha,
  status: "completed",
  conclusion: "failure",
  attempt: 2,
};
const job = {
  id: 91,
  run_id: runId,
  head_sha: headSha,
  name: "Validate plugin and contracts",
  steps: [
    { name: "Setup", number: 1, status: "completed", conclusion: "success" },
    {
      name: "pnpm validate",
      number: 2,
      status: "completed",
      conclusion: "failure",
    },
    {
      name: "Publish diagnostics",
      number: 3,
      status: "completed",
      conclusion: "failure",
    },
  ],
};

function fixture(
  options: {
    checks?: Array<Record<string, unknown>>;
    checkFailure?: ReturnType<typeof result>;
    logFailure?: ReturnType<typeof result>;
    logError?: Error;
    log?: string;
    jobs?: (typeof job)[];
    runHead?: string;
    runStatus?: string;
    observedAttempt?: number;
    observedStatus?: string;
  } = {},
) {
  let runReads = 0;
  const log = [
    `${job.name}\tSetup\tDo not include successful step output`,
    `${job.name}\tpnpm validate\t${"old line\n".repeat(1_000)}`,
    `${job.name}\tpnpm validate\t${"x".repeat(CI_STEP_LOG_BYTE_CAP - 80)}\u00e9\u00e9`,
    `${job.name}\tpnpm validate\tskills/handoff/SKILL.md: references unsupported CLI command handoff claim`,
    `${job.name}\tPublish diagnostics\tlast diagnostic line`,
  ].join("\n");
  const runner = new RoutingRunner((request) => {
    const args = request.args ?? [];
    if (args.some((arg) => arg.includes("/check-runs?"))) {
      return (
        options.checkFailure ??
        result(JSON.stringify([{ check_runs: options.checks ?? [check] }]))
      );
    }
    if (args.includes("--json")) {
      runReads += 1;
      return result(
        JSON.stringify({
          ...run,
          headSha: options.runHead ?? headSha,
          status:
            runReads > 1
              ? (options.observedStatus ?? options.runStatus ?? run.status)
              : (options.runStatus ?? run.status),
          attempt:
            runReads > 1
              ? (options.observedAttempt ?? run.attempt)
              : run.attempt,
        }),
      );
    }
    if (args.some((arg) => arg.includes("/attempts/2/jobs?"))) {
      return result(
        JSON.stringify([{ jobs: options.jobs ?? [job] }, { jobs: [] }]),
      );
    }
    if (args.includes("--log-failed")) {
      if (options.logError !== undefined) throw options.logError;
      return options.logFailure ?? result(options.log ?? log);
    }
    throw new Error(`Unexpected request: ${args.join(" ")}`);
  });
  return {
    github: new GitHubAdapter(runner, "owner/repo", "."),
    runner,
  };
}

describe("head-bound builder CI findings", () => {
  it("reads failing check names, run IDs and bounded tails for every failing step", async () => {
    const { github, runner } = fixture({
      checks: [check, { ...check, id: 2, name: "Required CI" }],
    });
    const findings = await readBuildCiFindings(github, headSha);
    expect(findings.state).toBe("present");
    expect(BuildCiFindingsSchema.safeParse(findings).success).toBe(true);
    expect(findings).toMatchObject({
      sha: headSha,
      failures: [
        {
          id: 1,
          name: "Validate",
          runId,
          steps: [
            {
              jobId: 91,
              jobName: job.name,
              stepName: "pnpm validate",
              stepNumber: 2,
              truncated: true,
            },
            {
              stepName: "Publish diagnostics",
              log: "last diagnostic line",
              truncated: false,
            },
          ],
        },
        { id: 2, name: "Required CI", runId },
      ],
    });
    if (findings.state !== "present") throw new Error("Expected CI findings");
    const steps = findings.failures[0]!.steps;
    expect(steps).toHaveLength(2);
    expect(steps[0]!.log).toContain("references unsupported CLI command");
    expect(steps[0]!.log).not.toContain("old line");
    expect(steps[0]!.log).not.toContain("successful step output");
    for (const step of steps)
      expect(Buffer.byteLength(step.log, "utf8")).toBeLessThanOrEqual(
        CI_STEP_LOG_BYTE_CAP,
      );
    expect(
      runner.requests.filter((request) =>
        request.args?.includes("--log-failed"),
      ),
    ).toHaveLength(1);
    expect(runner.requests.every((request) => request.githubAuth)).toBe(true);
    expect(runner.requests[0]!.args).toContain(
      `repos/owner/repo/commits/${headSha}/check-runs?per_page=100`,
    );
    expect(runner.requests[2]!.args).toContain(
      `repos/owner/repo/actions/runs/${runId}/attempts/2/jobs?per_page=100`,
    );
    expect(runner.requests[3]!.args).toEqual([
      "run",
      "view",
      String(runId),
      "--repo",
      "owner/repo",
      "--attempt",
      "2",
      "--job",
      "91",
      "--log-failed",
    ]);
  });

  it("caps an oversized final line without splitting UTF-8 characters", async () => {
    const { github } = fixture({
      jobs: [{ ...job, steps: [job.steps[1]!] }],
      log: `${job.name}\tpnpm validate\t${"\u00e9".repeat(3_000)}last`,
    });
    const findings = await readBuildCiFindings(github, headSha);
    if (findings.state !== "present") throw new Error("Expected CI findings");
    const step = findings.failures[0]!.steps[0]!;
    expect(step.truncated).toBe(true);
    expect(Buffer.byteLength(step.log, "utf8")).toBe(CI_STEP_LOG_BYTE_CAP);
    expect(step.log.endsWith("last")).toBe(true);
    expect(step.log).not.toContain("\ufffd");
  });

  it.each([
    { checks: [] },
    { checks: [{ ...check, conclusion: "success" }] },
    { checks: [check, { ...check, id: 2, conclusion: "success" }] },
    {
      checks: [
        { ...check, name: "Skipped", conclusion: "skipped" },
        { ...check, name: "Neutral", conclusion: "neutral" },
        { ...check, name: "Pending", status: "in_progress", conclusion: null },
      ],
    },
  ])(
    "proves empty findings from a successful check read",
    async ({ checks }) => {
      const { github, runner } = fixture({ checks });
      expect(await readBuildCiFindings(github, headSha)).toEqual({
        state: "empty",
        sha: headSha,
        failures: [],
      });
      expect(runner.requests).toHaveLength(1);
    },
  );

  it.each([
    { checkFailure: result("", 1, "gh: Forbidden (HTTP 403)") },
    { checkFailure: result("invalid JSON") },
    { logFailure: result("", 1, "gh: Not Found (HTTP 404)") },
    { log: "" },
    { log: `${job.name}\tSetup\tonly successful step output` },
    { jobs: [] },
    { checks: [{ ...check, details_url: null }] },
    {
      logError: new OutcomeError(
        "OUTPUT_LIMIT",
        "Process output exceeded limit",
      ),
    },
  ])("makes unreadable diagnostics explicit: %j", async (options) => {
    const { github } = fixture(options);
    const findings = await readBuildCiFindings(github, headSha);
    expect(findings).toMatchObject({ state: "unreadable", sha: headSha });
    expect(BuildCiFindingsSchema.safeParse(findings).success).toBe(true);
  });

  it("preserves readable findings when a different check has no run ID", async () => {
    const { github } = fixture({
      checks: [check, { ...check, id: 2, name: "External", details_url: null }],
    });
    expect(await readBuildCiFindings(github, headSha)).toMatchObject({
      state: "unreadable",
      failures: [
        { name: "Validate", state: "present", runId },
        { name: "External", state: "unreadable" },
      ],
    });
  });

  it.each(["queued", "in_progress", "waiting"])(
    "reports a failed check's logs as unreadable while its workflow is %s",
    async (runStatus) => {
      const { github, runner } = fixture({
        runStatus,
        checks: [
          check,
          {
            ...check,
            id: 2,
            name: "Sibling job",
            status: "in_progress",
            conclusion: null,
          },
        ],
      });
      const findings = await readBuildCiFindings(github, headSha);
      expect(findings).toEqual({
        state: "unreadable",
        sha: headSha,
        reason: "Some failing checks or step logs could not be read",
        failures: [
          {
            id: check.id,
            name: check.name,
            runId,
            state: "unreadable",
            reason:
              "GITHUB_FAILURE: CI workflow is not completed; failing step logs are not yet available",
          },
        ],
      });
      expect(BuildCiFindingsSchema.safeParse(findings).success).toBe(true);
      expect(runner.requests).toHaveLength(2);
      expect(
        runner.requests.some((request) =>
          request.args?.includes("--log-failed"),
        ),
      ).toBe(false);
    },
  );

  it.each([
    { runHead: "b".repeat(40) },
    { runHead: "b".repeat(40), runStatus: "in_progress" },
    { jobs: [{ ...job, head_sha: "b".repeat(40) }] },
    { jobs: [{ ...job, run_id: runId + 1 }] },
    { observedAttempt: 3 },
    { observedStatus: "in_progress" },
  ])("stops instead of binding stale logs to the PR: %j", async (options) => {
    const { github } = fixture(options);
    await expect(readBuildCiFindings(github, headSha)).rejects.toMatchObject({
      outcome: { code: "STALE" },
    });
  });

  it("does not disguise unexpected implementation errors as unreadable CI", async () => {
    const error = new Error("implementation bug");
    const { github } = fixture({ logError: error });
    await expect(readBuildCiFindings(github, headSha)).rejects.toBe(error);
  });
});

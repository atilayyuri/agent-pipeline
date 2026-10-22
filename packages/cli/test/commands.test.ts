import { afterEach, describe, expect, it } from "vitest";
import { ESLint } from "eslint";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { generateKeyPairSync, sign } from "node:crypto";
import { createServer } from "node:net";
import { hostname } from "node:os";
import path from "node:path";
import {
  BuildRecordSchema,
  ClaimRecordSchema,
  RangeVerdictSchema,
  ReviewVerdictSchema,
  VerificationEvidenceSchema,
  decodeArtifact,
  encodeArtifact,
  evidenceDigest,
} from "../src/artifacts.js";
import {
  deviationsFrom,
  executeCommand,
  parseEvidence,
  requiredCommands,
  verifyEvidencePolicy,
} from "../src/commands.js";
import {
  configDigest,
  configToYaml,
  createDefaultConfig,
  type PipelineConfig,
} from "../src/config.js";
import { resolveClaimState } from "../src/claims.js";
import {
  resolveRoleCredential,
  withRoleCredentials,
} from "../src/credentials.js";
import { NodeProcessRunner, type ProcessRequest } from "../src/process.js";
import { UserConfigSchema } from "../src/user-config.js";
import { reviewRubric } from "../src/review-rubric.js";
import { GitHubAdapter } from "../src/github.js";
import { prepareRequiredReading } from "../src/required-reading.js";
import {
  authorizeManagedDirtyResume,
  withManagedDirtyResumeScope,
  type ManagedDirtyResumeScope,
} from "../src/managed-dirty-resume.js";
import {
  cleanup,
  result,
  RoutingRunner,
  testConfig,
  workspace,
} from "./helpers.js";
const directories: string[] = [];
const baseSha = "b".repeat(40);
const headSha = "a".repeat(40);
const baseTree = "c".repeat(40);
const headTree = "d".repeat(40);

afterEach(async () => {
  await Promise.all(directories.splice(0).map(cleanup));
});

describe("repository ignore rules", () => {
  it("ignores interrupted test workspaces during linting without excluding CLI sources", async () => {
    const eslint = new ESLint();
    expect(
      await eslint.isPathIgnored(
        path.resolve("test/.work/interrupted/src/resumed.ts"),
      ),
    ).toBe(true);
    expect(await eslint.isPathIgnored(path.resolve("src/commands.ts"))).toBe(
      false,
    );
  });

  it("keeps interrupted test workspaces out of Git status", async () => {
    const directory = await workspace("interrupted-workspace");
    try {
      await writeFile(path.join(directory, "scratch.txt"), "left behind\n");
      const status = await new NodeProcessRunner().run({
        command: "git",
        args: [
          "status",
          "--porcelain",
          "--untracked-files=all",
          "--",
          "test/.work",
        ],
        cwd: path.resolve("."),
      });
      expect(status.exitCode).toBe(0);
      expect(status.stdout).toBe("");
    } finally {
      await cleanup(directory);
    }
  });
});

function policyConfig(overrides: Partial<PipelineConfig> = {}): PipelineConfig {
  return testConfig({
    commands: {
      test: {
        run: ["node", "--test"],
        timeoutSeconds: 60,
        when: "always",
        paths: ["**"],
        required: true,
      },
    },
    ...overrides,
  });
}

function policyRoute(
  request: ProcessRequest,
  config: PipelineConfig,
): ReturnType<typeof result> | undefined {
  const args = request.args ?? [];
  if (request.command === "git" && args.join(" ") === "remote get-url origin") {
    return result("https://github.com/owner/repo.git\n");
  }
  if (request.command !== "gh") return undefined;
  const joined = args.join(" ");
  if (joined === "api repos/owner/repo") {
    return result(JSON.stringify({ default_branch: "main" }));
  }
  if (joined === "api repos/owner/repo/commits/main") {
    return result(JSON.stringify({ sha: baseSha }));
  }
  if (
    joined ===
    `api repos/owner/repo/contents/.agent-pipeline.yml?ref=${baseSha}`
  ) {
    return result(
      JSON.stringify({
        type: "file",
        encoding: "base64",
        content: Buffer.from(configToYaml(config)).toString("base64"),
        sha: "e".repeat(40),
      }),
    );
  }
  return undefined;
}

function prJson(
  buildBody: string,
  autoMerge: unknown = null,
  merged = false,
): Record<string, unknown> {
  return {
    number: 7,
    title: "PR",
    body: buildBody,
    state: merged ? "closed" : "open",
    user: { login: "builder" },
    labels: [],
    draft: false,
    auto_merge: autoMerge,
    merged_at: merged ? "2026-08-19T10:05:00.000Z" : null,
    merge_commit_sha: merged ? baseSha : null,
    changed_files: 3001,
    additions: 4,
    deletions: 0,
    head: { sha: headSha, ref: "feature" },
    base: { sha: baseSha, ref: "main" },
  };
}

function evidence(config: PipelineConfig, sha = headSha) {
  const unsigned = {
    version: 2 as const,
    kind: "verification" as const,
    sha,
    issue: 9,
    actor: "builder",
    role: "builder" as const,
    ...(config.authentication?.mode === "shared-login"
      ? {
          worker: {
            role: "builder" as const,
            runId: "33333333-3333-4333-8333-333333333333",
          },
        }
      : {}),
    policySha: baseSha,
    configDigest: configDigest(config),
    commands: [
      {
        name: "test",
        argv: ["node", "--test"],
        exitCode: 0 as const,
        durationMs: 10,
        outputDigest: "f".repeat(64),
      },
    ],
    createdAt: "2026-08-19T10:00:00.000Z",
  };
  return VerificationEvidenceSchema.parse({
    ...unsigned,
    digest: evidenceDigest(unsigned),
  });
}

function pullRequestCommits(commitActors: readonly string[]) {
  const shas = [
    ...commitActors.map((_, index) =>
      (index + 1).toString(16).padStart(40, "c"),
    ),
    headSha,
  ];
  const identity = (name: string) => ({ name, email: `${name}@example.com` });
  return shas.map((sha, index) => {
    const login = commitActors[index];
    return {
      sha,
      parents: [{ sha: index === 0 ? baseSha : shas[index - 1]! }],
      commit: {
        author: identity(login ?? "head"),
        committer: identity(login ?? "head"),
        message: `Commit ${index + 1}\n\nBody`,
      },
      author: login === undefined ? null : { login },
      committer: login === undefined ? null : { login },
    };
  });
}

function shipRunner(
  config: PipelineConfig,
  currentActor = "shipper",
  commitActors: string[] = [],
  checkRuns: Array<Record<string, unknown>> = [
    {
      id: 1,
      name: "test",
      status: "completed",
      conclusion: "success",
    },
  ],
  prBody?: string,
  issue: { label?: string; state?: string } = {},
  files = ["src/index.ts"],
) {
  const verification = evidence(config);
  const historicalClaim = ClaimRecordSchema.parse({
    version: 2,
    kind: "claim",
    action: "acquire",
    issue: 9,
    actor: "builder",
    laneNonce: "11111111-1111-4111-8111-111111111111",
    tokenNonce: "22222222-2222-4222-8222-222222222222",
    createdAt: "2026-08-19T09:45:00.000Z",
    expiresAt: "2026-08-19T10:00:00.000Z",
    policySha: baseSha,
    configDigest: configDigest(config),
  });
  const build = BuildRecordSchema.parse({
    version: 1,
    kind: "build-record",
    ...(verification.worker === undefined
      ? {}
      : { worker: verification.worker }),
    issue: 9,
    sha: headSha,
    claimant: "builder",
    builder: "builder",
    laneNonce: "11111111-1111-4111-8111-111111111111",
    claimTokenNonce: historicalClaim.tokenNonce,
    policySha: baseSha,
    configDigest: configDigest(config),
    evidenceDigest: verification.digest,
    createdAt: "2026-08-19T10:00:00.000Z",
  });
  const verdict = ReviewVerdictSchema.parse({
    version: 2,
    kind: "review-verdict",
    sha: headSha,
    actor:
      config.authentication?.mode === "shared-login" ? "builder" : "reviewer",
    ...(config.authentication?.mode === "shared-login"
      ? {
          worker: {
            role: "reviewer",
            runId: "44444444-4444-4444-8444-444444444444",
          },
        }
      : {}),
    role: "reviewer",
    policySha: baseSha,
    configDigest: configDigest(config),
    namespace: "source",
    verdict: "approve",
    summary: "approved",
    createdAt: "2026-08-19T10:01:00.000Z",
  });
  const comments = [
    [
      {
        id: 1,
        body: encodeArtifact("build-record", build),
        created_at: "2026-08-19T09:59:00.000Z",
        user: { login: "builder" },
      },
      {
        id: 2,
        body: encodeArtifact("verification", verification),
        created_at: "2026-08-19T10:00:00.000Z",
        user: { login: "builder" },
      },
      {
        id: 3,
        body: encodeArtifact("review-verdict", verdict),
        created_at: "2026-08-19T10:01:00.000Z",
        user: { login: verdict.actor },
      },
    ],
  ];
  const mutableComments = comments[0]!;
  let pullRequestBody = prBody;
  let prReads = 0;
  let issueLabels = [issue.label ?? "status:ready-to-ship"];
  let workflowAttempt = 1;
  const runner = new RoutingRunner((request) => {
    const policy = policyRoute(request, config);
    if (policy !== undefined) return policy;
    const args = request.args ?? [];
    const joined = args.join(" ");
    if (joined === "api repos/owner/repo/issues/9") {
      return result(
        JSON.stringify({
          number: 9,
          title: "Original issue",
          body: "## Acceptance criteria\n\n- All tests pass.\n",
          state: issue.state ?? "open",
          user: { login: "operator" },
          labels: issueLabels,
        }),
      );
    }
    if (args.includes("PUT") && joined.includes("/issues/9/labels")) {
      issueLabels = (JSON.parse(request.input ?? "{}") as { labels: string[] })
        .labels;
      return result(JSON.stringify(issueLabels));
    }
    if (joined === "api repos/owner/repo/pulls/7") {
      prReads += 1;
      return result(
        JSON.stringify(
          prJson(
            pullRequestBody ?? `${encodeArtifact("build-record", build)}`,
            prReads >= 3 ? {} : null,
          ),
        ),
      );
    }
    if (
      joined ===
      `api repos/owner/repo/compare/${baseSha}...${headSha}?per_page=1`
    ) {
      return result(JSON.stringify({ merge_base_commit: { sha: baseSha } }));
    }
    if (joined === `api repos/owner/repo/git/commits/${baseSha}`) {
      return result(JSON.stringify({ tree: { sha: baseTree } }));
    }
    if (joined === `api repos/owner/repo/git/commits/${headSha}`) {
      return result(JSON.stringify({ tree: { sha: headTree } }));
    }
    if (joined === `api repos/owner/repo/git/trees/${baseTree}`) {
      return result(
        JSON.stringify({
          truncated: false,
          tree: files.map((file) => ({
            path: file,
            mode: "100644",
            type: "blob",
            sha: "1".repeat(40),
          })),
        }),
      );
    }
    if (joined === `api repos/owner/repo/git/trees/${headTree}`) {
      return result(
        JSON.stringify({
          truncated: false,
          tree: files.map((file) => ({
            path: file,
            mode: "100644",
            type: "blob",
            sha: "2".repeat(40),
          })),
        }),
      );
    }
    if (
      joined ===
      "api --paginate --slurp repos/owner/repo/issues/7/comments?per_page=100"
    ) {
      return result(JSON.stringify([[...mutableComments]]));
    }
    if (
      joined ===
      "api --paginate --slurp repos/owner/repo/issues/9/comments?per_page=100"
    ) {
      return result(
        JSON.stringify([
          [
            {
              id: 9,
              body: encodeArtifact("claim", historicalClaim),
              created_at: historicalClaim.createdAt,
              user: { login: "builder" },
            },
          ],
        ]),
      );
    }
    if (
      joined ===
      `api --paginate --slurp repos/owner/repo/commits/${headSha}/check-runs?per_page=100`
    ) {
      return result(
        JSON.stringify([
          {
            check_runs: checkRuns,
          },
        ]),
      );
    }
    if (
      joined ===
      "api --paginate --slurp repos/owner/repo/pulls/7/commits?per_page=100"
    ) {
      return result(JSON.stringify([pullRequestCommits(commitActors)]));
    }
    if (args[0] === "api" && args[1] === "graphql") {
      const query =
        args.find((argument) => argument.startsWith("query=")) ?? "";
      if (query.includes("reviewThreads")) {
        return result(
          JSON.stringify([
            {
              data: {
                repository: {
                  pullRequest: {
                    reviewThreads: {
                      nodes: [],
                      pageInfo: { hasNextPage: false, endCursor: null },
                    },
                  },
                },
              },
            },
          ]),
        );
      }
      return result(
        JSON.stringify({
          data: {
            repository: {
              pullRequest: { mergeQueueEntry: { position: 1 } },
            },
          },
        }),
      );
    }
    if (joined === "api user") {
      return result(JSON.stringify({ login: currentActor }));
    }
    if (
      args.includes("--method") &&
      args.includes("POST") &&
      joined.includes("/issues/7/comments")
    ) {
      const body = (JSON.parse(request.input ?? "{}") as { body: string }).body;
      const created = {
        id: 100 + mutableComments.length,
        body,
        created_at: "2026-08-19T10:02:00.000Z",
        user: { login: currentActor },
      };
      mutableComments.push(created);
      return result(JSON.stringify(created));
    }
    const commentMatch = /issues\/comments\/(\d+)/.exec(joined);
    if (commentMatch !== null) {
      if (args.includes("PATCH")) {
        const comment = mutableComments.find(
          (comment) => comment.id === Number(commentMatch[1]),
        );
        if (comment !== undefined)
          comment.body = (
            JSON.parse(request.input ?? "{}") as { body: string }
          ).body;
      }
      return result(
        JSON.stringify(
          mutableComments.find(
            (comment) => comment.id === Number(commentMatch[1]),
          ),
        ),
      );
    }
    if (args[0] === "run" && args[1] === "rerun") {
      workflowAttempt += 1;
      return result("");
    }
    if (args[0] === "run" && args[1] === "view") {
      return result(
        JSON.stringify({
          databaseId: 55,
          headSha,
          status: workflowAttempt > 1 ? "queued" : "completed",
          conclusion: workflowAttempt > 1 ? null : "failure",
          attempt: workflowAttempt,
        }),
      );
    }
    if (args[0] === "pr" && args[1] === "merge") return result("");
    throw new Error(`Unexpected request: ${request.command} ${joined}`);
  });
  return {
    runner,
    build,
    verification,
    comments: mutableComments,
    setPullRequestBody: (body: string) => {
      pullRequestBody = body;
    },
    setWorkflowAttempt: (attempt: number) => {
      workflowAttempt = attempt;
    },
  };
}

async function managedLane(root: string) {
  const directory = path.join(root, ".git", "agent-pipeline");
  const worktree = path.join(directory, "worktrees", "issue-9");
  const branch = "agent-pipeline/issue-9-11111111";
  await mkdir(path.join(directory, "lanes"), { recursive: true });
  await mkdir(worktree, { recursive: true });
  await writeFile(
    path.join(directory, "lanes", "9.json"),
    JSON.stringify({
      version: 1,
      repository: "owner/repo",
      issue: 9,
      nonce: "11111111-1111-4111-8111-111111111111",
      branch,
      worktree,
      baseSha,
      mode: "build",
    }),
  );
  return { branch, directory, worktree };
}

function shipRunnerWithLane(
  root: string,
  delegate: RoutingRunner,
  lane: Awaited<ReturnType<typeof managedLane>>,
  pullRequest: () => Record<string, unknown>,
  dirty = false,
) {
  return new RoutingRunner(async (request) => {
    const args = request.args ?? [];
    const joined = args.join(" ");
    if (joined === "api repos/owner/repo/pulls/7")
      return result(JSON.stringify(pullRequest()));
    if (request.command === "git") {
      if (joined === "rev-parse --path-format=absolute --git-common-dir")
        return result(path.join(root, ".git"));
      if (joined === "status --porcelain=v1 --untracked-files=all")
        return result(dirty ? "?? untracked.txt\n" : "");
      if (joined === "branch --show-current") return result(lane.branch);
      if (joined === "rev-parse HEAD") return result(headSha);
      if (joined === `worktree remove -- ${lane.worktree}`) return result();
      if (joined === `branch -D -- ${lane.branch}`) return result();
    }
    return await delegate.run(request);
  });
}

describe("shipping against the current base", () => {
  const advancedBase = "f".repeat(40);
  const comparePath = (base: string) =>
    `api repos/owner/repo/compare/${base}...${headSha}?per_page=1`;
  const rulesPath =
    "api --paginate --slurp repos/owner/repo/rules/branches/main?per_page=100";
  const checksRule = {
    type: "required_status_checks",
    parameters: {
      strict_required_status_checks_policy: false,
      required_status_checks: [{ context: "test" }],
    },
  };

  async function fixture(
    options: {
      liveBase?: string;
      mergeBase?: string;
      rules?: unknown[];
      rulesResponse?: ReturnType<typeof result>;
      config?: PipelineConfig;
      queued?: boolean;
    } = {},
  ) {
    const root = await workspace("ship-current-base");
    directories.push(root);
    const built = shipRunner(options.config ?? policyConfig());
    const liveBase = options.liveBase ?? advancedBase;
    const runner = new RoutingRunner(async (request) => {
      const joined = request.args?.join(" ");
      if (
        options.queued === false &&
        request.args?.[1] === "graphql" &&
        request.args.some((argument) => argument.includes("mergeQueueEntry"))
      ) {
        return result(
          JSON.stringify({
            data: { repository: { pullRequest: { mergeQueueEntry: null } } },
          }),
        );
      }
      if (
        joined ===
        "api --paginate --slurp repos/owner/repo/pulls?state=all&per_page=100"
      )
        return result(
          JSON.stringify([
            [prJson(encodeArtifact("build-record", built.build))],
          ]),
        );
      if (joined === "api repos/owner/repo/commits/main")
        return result(JSON.stringify({ sha: liveBase }));
      if (joined === comparePath(liveBase))
        return result(
          JSON.stringify({
            merge_base_commit: { sha: options.mergeBase ?? baseSha },
          }),
        );
      if (joined === rulesPath)
        return (
          options.rulesResponse ?? result(JSON.stringify([options.rules ?? []]))
        );
      return await built.runner.run(request);
    });
    return { ...built, runner, root };
  }

  it.each([false, true])(
    "routes a green PR behind main to builder sync with a current verdict: %s",
    async (hasVerdict) => {
      const f = await fixture({ queued: false });
      if (!hasVerdict) f.comments.splice(2, 1);
      const routed = await executeCommand(
        ["operate", "next-state", "--pr", "7"],
        { cwd: f.root, runner: f.runner },
      );
      expect(routed).toMatchObject({
        ok: true,
        code: "OK",
        data: {
          next: "builder",
          stop: null,
          blocked: {
            code: "STALE",
            data: { sha: headSha, baseSha: advancedBase },
          },
        },
      });
      expect(routed).toHaveProperty(
        "data.reason",
        expect.stringContaining("build sync"),
      );
      expect(
        f.runner.requests.some((request) =>
          request.args?.some((argument) => argument.includes("/check-runs")),
        ),
      ).toBe(false);
    },
  );

  it("requires a governance verdict on the current PR head before shipping", async () => {
    const config = policyConfig({
      reviews: {
        ...testConfig().reviews,
        governedRoots: [".agent-pipeline.yml", "src/**"],
      },
    });
    const f = await fixture({ liveBase: baseSha, config });
    const governance = {
      ...f.comments[2]!,
      id: 4,
      body: encodeArtifact(
        "review-verdict",
        ReviewVerdictSchema.parse({
          ...decodeArtifact(f.comments[2]!.body, "review-verdict"),
          namespace: "governance",
          sha: "e".repeat(40),
        }),
      ),
    };
    f.comments.push(governance);
    await expect(
      executeCommand(["ship", "check", "--pr", "7"], {
        cwd: f.root,
        runner: f.runner,
      }),
    ).rejects.toMatchObject({
      outcome: { code: "BLOCKED", data: { missingVerdicts: ["governance"] } },
    });
    governance.body = encodeArtifact(
      "review-verdict",
      ReviewVerdictSchema.parse({
        ...decodeArtifact(governance.body, "review-verdict"),
        sha: headSha,
      }),
    );
    expect(
      await executeCommand(["ship", "check", "--pr", "7"], {
        cwd: f.root,
        runner: f.runner,
      }),
    ).toMatchObject({
      ok: true,
      data: { namespaces: ["source", "governance"] },
    });
  });

  it.each([false, true])(
    "routes separate PR namespace reviewers when the source verdict is present: %s",
    async (sourceApproved) => {
      const config = policyConfig({
        reviews: {
          ...testConfig().reviews,
          governedRoots: [".agent-pipeline.yml", "src/**"],
        },
      });
      const f = await fixture({ liveBase: baseSha, queued: false, config });
      if (!sourceApproved) f.comments.splice(2, 1);
      expect(
        await executeCommand(["operate", "next-state", "--pr", "7"], {
          cwd: f.root,
          runner: f.runner,
        }),
      ).toMatchObject({
        ok: true,
        data: {
          next: "reviewer",
          stop: null,
          target: {
            namespace: sourceApproved ? "governance" : "source",
          },
          blocked: {
            code: "BLOCKED",
            data: {
              missingVerdicts: sourceApproved
                ? ["governance"]
                : ["source", "governance"],
            },
          },
        },
      });
    },
  );

  it.each([false, true])(
    "preserves effective merge-queue routing with a current verdict: %s",
    async (hasVerdict) => {
      const f = await fixture({
        queued: false,
        rules: [{ type: "merge_queue" }, checksRule],
      });
      if (!hasVerdict) f.comments.splice(2, 1);
      expect(
        await executeCommand(["operate", "next-state", "--pr", "7"], {
          cwd: f.root,
          runner: f.runner,
        }),
      ).toMatchObject({
        ok: true,
        data: { next: hasVerdict ? "shipper" : "reviewer", stop: null },
      });
    },
  );

  it("routes builder sync if the base advances after the initial freshness check", async () => {
    const f = await fixture({
      queued: false,
      liveBase: baseSha,
      mergeBase: baseSha,
    });
    f.comments.splice(2, 1);
    let baseReads = 0;
    const runner = new RoutingRunner(async (request) => {
      const joined = request.args?.join(" ");
      if (joined === "api repos/owner/repo/commits/main") {
        baseReads += 1;
        return result(
          JSON.stringify({ sha: baseReads === 1 ? baseSha : advancedBase }),
        );
      }
      if (joined === comparePath(advancedBase))
        return result(JSON.stringify({ merge_base_commit: { sha: baseSha } }));
      return await f.runner.run(request);
    });
    const routed = await executeCommand(
      ["operate", "next-state", "--pr", "7"],
      { cwd: f.root, runner },
    );
    expect(routed).toMatchObject({
      ok: true,
      data: {
        next: "builder",
        stop: null,
        blocked: { code: "STALE", data: { baseSha: advancedBase } },
      },
    });
    expect(routed).toHaveProperty(
      "data.reason",
      expect.stringContaining("build sync"),
    );
    expect(baseReads).toBe(2);
  });

  it.each([baseSha, advancedBase])(
    "refuses green CI and review when live base %s is not an ancestor, even with a recorded PR base",
    async (liveBase) => {
      const f = await fixture({ liveBase, mergeBase: "e".repeat(40) });
      const check = executeCommand(["ship", "check", "--pr", "7"], {
        cwd: f.root,
        runner: f.runner,
      });
      await expect(check).rejects.toMatchObject({
        outcome: {
          code: "STALE",
          data: { sha: headSha, baseSha: liveBase },
        },
      });
      await expect(check).rejects.toThrow(
        /build sync.*CI and independent review/,
      );
    },
  );

  it("accepts a head containing the current base even when the recorded PR base is older", async () => {
    const f = await fixture({ mergeBase: advancedBase });
    expect(
      await executeCommand(["ship", "check", "--pr", "7"], {
        cwd: f.root,
        runner: f.runner,
      }),
    ).toMatchObject({
      ok: true,
      data: { baseSha: advancedBase, viaMergeQueue: false },
    });
  });

  it.each([
    { name: "no queue", rules: [] },
    {
      name: "a queue without merged-result checks",
      rules: [{ type: "merge_queue" }],
    },
    { name: "checks without a queue", rules: [checksRule] },
  ])("refuses a stale head with $name", async ({ rules }) => {
    const f = await fixture({
      rules,
      config: policyConfig({
        merge: { strategy: "squash", requireQueue: true },
      }),
    });
    await expect(
      executeCommand(["ship", "enqueue", "--pr", "7"], {
        cwd: f.root,
        runner: f.runner,
      }),
    ).rejects.toMatchObject({ outcome: { code: "STALE" } });
    expect(
      f.runner.requests.some((request) => request.args?.[0] === "pr"),
    ).toBe(false);
  });

  it.each([
    result("", 1, "gh: Resource not accessible by integration (HTTP 403)"),
    result(
      JSON.stringify([[{ type: "required_status_checks", parameters: {} }]]),
    ),
  ])(
    "does not grant a queue exception for unreadable or malformed rules",
    async (rulesResponse) => {
      const f = await fixture({ rulesResponse });
      await expect(
        executeCommand(["ship", "check", "--pr", "7"], {
          cwd: f.root,
          runner: f.runner,
        }),
      ).rejects.toMatchObject({
        outcome: {
          code: "STALE",
          data: { branchRules: { state: "unreadable" } },
        },
      });
    },
  );

  it("requires the actual queue path for a stale head with an active queue and required checks", async () => {
    const f = await fixture({ rules: [{ type: "merge_queue" }, checksRule] });
    expect(
      await executeCommand(["ship", "check", "--pr", "7"], {
        cwd: f.root,
        runner: f.runner,
      }),
    ).toMatchObject({ ok: true, data: { viaMergeQueue: true } });
    expect(
      await executeCommand(["ship", "enqueue", "--pr", "7"], {
        cwd: f.root,
        runner: f.runner,
      }),
    ).toMatchObject({ ok: true, data: { queue: { queued: true } } });
    const merge = f.runner.requests.find(
      (request) => request.args?.[0] === "pr",
    );
    expect(merge?.args).toContain("--match-head-commit");
    expect(merge?.args).not.toContain("--squash");
  });

  it("does not bypass fresh independent review for a queue exception", async () => {
    const f = await fixture({ rules: [{ type: "merge_queue" }, checksRule] });
    f.comments.splice(2, 1);
    await expect(
      executeCommand(["ship", "check", "--pr", "7"], {
        cwd: f.root,
        runner: f.runner,
      }),
    ).rejects.toMatchObject({
      outcome: {
        code: "BLOCKED",
        message: "Trusted independent verdicts are missing",
      },
    });
  });

  it("rechecks a base that advances during the ship gate before any merge mutation", async () => {
    const f = await fixture();
    let reads = 0;
    const runner = new RoutingRunner(async (request) => {
      if (request.args?.join(" ") === "api repos/owner/repo/commits/main") {
        reads += 1;
        return result(
          JSON.stringify({ sha: reads === 1 ? baseSha : advancedBase }),
        );
      }
      return await f.runner.run(request);
    });
    await expect(
      executeCommand(["ship", "enqueue", "--pr", "7"], {
        cwd: f.root,
        runner,
      }),
    ).rejects.toMatchObject({ outcome: { code: "STALE" } });
    expect(reads).toBe(2);
    expect(runner.requests.some((request) => request.args?.[0] === "pr")).toBe(
      false,
    );
  });
});

describe("repository doctor base enforcement", () => {
  it.each([
    {
      name: "classic strict protection",
      protection: {
        required_status_checks: { strict: true, contexts: ["test"] },
      },
      rules: [],
      upToDate: "present",
      queue: "absent",
    },
    {
      name: "strict effective rules",
      protection: {},
      rules: [
        {
          type: "required_status_checks",
          parameters: {
            strict_required_status_checks_policy: true,
            required_status_checks: [{ context: "test" }],
          },
        },
      ],
      upToDate: "present",
      queue: "absent",
    },
    {
      name: "an effective merge queue",
      protection: {},
      rules: [{ type: "merge_queue" }],
      upToDate: "absent",
      queue: "present",
    },
    {
      name: "no enforcement",
      protection: {},
      rules: [],
      upToDate: "absent",
      queue: "absent",
    },
    {
      name: "unreadable enforcement",
      protection: null,
      rules: null,
      upToDate: "unreadable",
      queue: "unreadable",
    },
  ])(
    "reports $name without confusing absent and unreadable",
    async ({ protection, rules, upToDate, queue }) => {
      const root = await workspace("doctor-base");
      directories.push(root);
      const config = policyConfig();
      await writeFile(
        path.join(root, ".agent-pipeline.yml"),
        configToYaml(config),
      );
      const runner = new RoutingRunner((request) => {
        const policy = policyRoute(request, config);
        if (policy !== undefined) return policy;
        const joined = request.args?.join(" ");
        if (
          joined === "auth status" ||
          joined === "status --porcelain=v1 --untracked-files=all"
        )
          return result();
        if (joined === "rev-parse --show-toplevel") return result(root);
        if (joined === "api repos/owner/repo/branches/main/protection")
          return protection === null
            ? result(
                "",
                1,
                "gh: Resource not accessible by integration (HTTP 403)",
              )
            : result(JSON.stringify(protection));
        if (joined === "api repos/owner/repo/rulesets?includes_parents=true")
          return result("[]");
        if (
          joined ===
          "api --paginate --slurp repos/owner/repo/rules/branches/main?per_page=100"
        )
          return rules === null
            ? result(
                "",
                1,
                "gh: Resource not accessible by integration (HTTP 403)",
              )
            : result(JSON.stringify([rules]));
        if (
          joined === "api repos/owner/repo/contents/.github/CODEOWNERS?ref=main"
        )
          return result("", 1, "gh: Not Found (HTTP 404)");
        throw new Error(`Unexpected request: ${request.command} ${joined}`);
      });
      expect(
        await executeCommand(["repository", "doctor"], { cwd: root, runner }),
      ).toMatchObject({
        ok: true,
        data: {
          enforcement: {
            upToDateBranch: { state: upToDate },
            mergeQueue: { state: queue },
          },
        },
      });
      expect(
        runner.requests.filter((request) =>
          request.args?.some((arg) => arg.includes("/rules/branches/")),
        ),
      ).toHaveLength(1);
    },
  );
});

describe("status alias setup inspection", () => {
  it.each([
    "lifecycle:\n  statusAliases: null\n",
    "lifecycle:\n  statusAliases: { ready: unknown }\n",
    "lifecycle:\n  statusAliases: { ready: ready-for-agent }\n",
    "aliases: &aliases { ready: ready-for-agent }\nlifecycle:\n  statusAliases: *aliases\n",
    "mapping: &mapping { statusAliases: { ready: ready-for-agent } }\nlifecycle: *mapping\n",
  ])(
    "onboard inspect reports an invalid existing adapter with lifecycle %j",
    async (lifecycleYaml) => {
      const root = await workspace("onboard-invalid-adapter");
      directories.push(root);
      await writeFile(
        path.join(root, ".agent-pipeline.yml"),
        `${configToYaml(policyConfig()).replace("schemaVersion: 1", "schemaVersion: 2")}\n${lifecycleYaml}`,
      );
      const runner = new RoutingRunner((request) => {
        const joined = request.args?.join(" ");
        if (joined === "rev-parse --show-toplevel") return result(root);
        if (joined === "remote get-url origin")
          return result("https://github.com/owner/repo.git");
        if (joined === "branch --show-current") return result("main");
        if (joined === "status --porcelain=v1 --untracked-files=all")
          return result();
        throw new Error(`Unexpected request: ${request.command} ${joined}`);
      });
      await expect(
        executeCommand(["onboard", "inspect"], { cwd: root, runner }),
      ).rejects.toMatchObject({ outcome: { code: "CONFIG_INVALID" } });
    },
  );

  it.each([
    ["no lifecycle", ""],
    ["empty lifecycle", "lifecycle: {}\n"],
    ["invalid lifecycle without aliases", "lifecycle: false\n"],
    ["empty aliases", "lifecycle:\n  statusAliases: {}\n"],
    [
      "empty aliases through a YAML reference",
      "empty: &empty {}\nlifecycle:\n  statusAliases: *empty\n",
    ],
    [
      "empty lifecycle through a YAML reference",
      "empty: &empty {}\nlifecycle: *empty\n",
    ],
    ["malformed YAML without aliases", "project: [unfinished\n"],
  ])(
    "onboard inspect keeps its default proposal for an invalid adapter with %s",
    async (_name, lifecycleYaml) => {
      const root = await workspace("onboard-no-aliases");
      directories.push(root);
      await writeFile(
        path.join(root, ".agent-pipeline.yml"),
        `${configToYaml(policyConfig()).replace("schemaVersion: 1", "schemaVersion: 2")}\n${lifecycleYaml}`,
      );
      const runner = new RoutingRunner((request) => {
        const joined = request.args?.join(" ");
        if (joined === "rev-parse --show-toplevel") return result(root);
        if (joined === "remote get-url origin")
          return result("https://github.com/owner/repo.git");
        if (joined === "branch --show-current") return result("main");
        if (joined === "status --porcelain=v1 --untracked-files=all")
          return result();
        throw new Error(`Unexpected request: ${request.command} ${joined}`);
      });
      const outcome = await executeCommand(["onboard", "inspect"], {
        cwd: root,
        runner,
      });
      expect(outcome).toMatchObject({
        ok: true,
        code: "OK",
      });
      expect(outcome.data).toHaveProperty(
        "proposedConfig",
        createDefaultConfig(path.basename(root), "owner/repo"),
      );
      expect(outcome.data).not.toHaveProperty("statusLabels");
      expect(outcome.data).toHaveProperty("proposedAgents");
    },
  );

  it.each([
    "    ready: unknown\n",
    "    ready-for-agent: parked\n",
    "    Ready-For-Agent: parked\n",
    "    Ready: ready-for-agent\n    ready: parked\n",
    "    ready: parked\n    READY: ready-for-agent\n",
    "    first: parked\n    second: parked\n",
    "    busy: building\n",
  ])("config validate refuses invalid aliases: %j", async (aliases) => {
    const root = await workspace("invalid-status-alias");
    directories.push(root);
    await writeFile(
      path.join(root, ".agent-pipeline.yml"),
      `${configToYaml(policyConfig())}\nlifecycle:\n  statusAliases:\n${aliases}`,
    );
    await expect(
      executeCommand(["config", "validate"], {
        cwd: root,
        runner: new RoutingRunner(() => {
          throw new Error("Validation must not use GitHub");
        }),
      }),
    ).rejects.toMatchObject({ outcome: { code: "CONFIG_INVALID" } });
  });

  it.each([
    [[], "Governed roots must not be empty"],
    [[".decisions/**"], "Governed roots must match .agent-pipeline.yml"],
  ])(
    "config validate refuses invalid governed roots: %j",
    async (governedRoots, message) => {
      const root = await workspace("invalid-governed-roots");
      directories.push(root);
      const config = policyConfig();
      await writeFile(
        path.join(root, ".agent-pipeline.yml"),
        JSON.stringify({
          ...config,
          reviews: { ...config.reviews, governedRoots },
        }),
      );
      const validation = executeCommand(["config", "validate"], {
        cwd: root,
        runner: new RoutingRunner(() => {
          throw new Error("Validation must not use GitHub");
        }),
      });
      await expect(validation).rejects.toMatchObject({
        outcome: { code: "CONFIG_INVALID" },
      });
      await expect(validation).rejects.toHaveProperty(
        "outcome.data.issues",
        expect.arrayContaining([
          expect.objectContaining({ path: "reviews.governedRoots", message }),
        ]),
      );
    },
  );

  it.each([
    ["onboard", "inspect"],
    ["repository", "doctor"],
  ])(
    "reports aliased labels without proposing canonical replacements through %j",
    async (...argv) => {
      const root = await workspace("status-alias-setup");
      directories.push(root);
      const config = policyConfig({
        lifecycle: {
          statusAliases: { ready: "ready-for-agent", blocked: "parked" },
        },
      });
      await writeFile(
        path.join(root, ".agent-pipeline.yml"),
        configToYaml(config),
      );
      const runner = new RoutingRunner((request) => {
        const policy = policyRoute(request, config);
        if (policy !== undefined) return policy;
        const joined = request.args?.join(" ");
        if (
          joined === "auth status" ||
          joined === "status --porcelain=v1 --untracked-files=all"
        )
          return result();
        if (joined === "rev-parse --show-toplevel") return result(root);
        if (joined === "branch --show-current") return result("main");
        if (
          joined ===
          "api --paginate --slurp repos/owner/repo/labels?per_page=100"
        )
          return result(
            JSON.stringify([
              [{ name: "status:ready" }],
              [{ name: "status:blocked" }],
            ]),
          );
        if (joined === "api repos/owner/repo/branches/main/protection")
          return result("{}");
        if (joined === "api repos/owner/repo/rulesets?includes_parents=true")
          return result("[]");
        if (
          joined ===
          "api --paginate --slurp repos/owner/repo/rules/branches/main?per_page=100"
        )
          return result("[[]]");
        if (
          joined === "api repos/owner/repo/contents/.github/CODEOWNERS?ref=main"
        )
          return result("", 1, "gh: Not Found (HTTP 404)");
        throw new Error(`Unexpected request: ${request.command} ${joined}`);
      });
      const outcome = await executeCommand(argv, { cwd: root, runner });
      expect(outcome.data).toMatchObject({
        statusLabels: {
          present: ["status:ready", "status:blocked"],
          missing: [
            "status:needs-triage",
            "status:ready-for-human",
            "status:claimed",
            "status:planned",
            "status:building",
            "status:review",
            "status:repair",
            "status:ci-healing",
            "status:ready-to-ship",
            "status:merge-queued",
            "status:merged",
          ],
        },
      });
      if (argv[0] === "onboard") {
        expect(outcome.data).toMatchObject({
          proposedConfig: { lifecycle: config.lifecycle },
        });
      }
      await expect(
        executeCommand(["config", "validate"], { cwd: root, runner }),
      ).resolves.toMatchObject({ code: "OK" });
    },
  );
});

describe("builder repair findings", () => {
  async function repairFixture(
    overrides: Partial<PipelineConfig> = {},
    label = "status:repair",
  ) {
    const root = await workspace("builder-repair");
    directories.push(root);
    const config = policyConfig(overrides);
    const fixture = shipRunner(config, "builder", [], undefined, undefined, {
      label,
    });
    const options: {
      commentsResponse?: ReturnType<typeof result>;
      moveHeadAtRead?: number;
      prBody?: string;
      localSha?: string;
      diverged?: boolean;
      ciResponse?: ReturnType<typeof result>;
      ciJobsResponse?: ReturnType<typeof result>;
      ciLogResponse?: ReturnType<typeof result>;
      ciRunStatus?: string;
    } = {};
    let prReads = 0;
    const runner = new RoutingRunner(async (request) => {
      const args = request.args ?? [];
      const joined = args.join(" ");
      if (request.command === "git") {
        if (args[0] === "merge-base" && args[2] === headSha && options.diverged)
          return result("", 1);
        if (args[0] === "log")
          return result(
            options.localSha === undefined || options.localSha === headSha
              ? ""
              : `${options.localSha}\x1fInherited repair\0`,
          );
        if (
          args[0] === "status" ||
          args[0] === "merge-base" ||
          args[0] === "cat-file"
        )
          return result();
        if (joined === "rev-parse --absolute-git-dir")
          return result(path.join(root, ".git"));
        if (joined === "rev-parse --show-toplevel") return result(root);
        if (args[0] === "fetch") return result();
        if (joined === `rev-parse --verify ${baseSha}^{commit}`)
          return result(baseSha);
        if (joined === "rev-parse HEAD")
          return result(options.localSha ?? headSha);
        if (joined === "branch --show-current") return result("feature");
      }
      if (request.command === "gh" && joined === "api user")
        return result(JSON.stringify({ login: "builder", id: 25 }));
      if (args.includes("--log-failed") && options.ciLogResponse !== undefined)
        return options.ciLogResponse;
      if (
        joined.includes("/actions/runs/55/attempts/1/jobs?") &&
        options.ciJobsResponse !== undefined
      )
        return options.ciJobsResponse;
      if (
        joined ===
          `api --paginate --slurp repos/owner/repo/commits/${headSha}/check-runs?per_page=100` &&
        options.ciResponse !== undefined
      )
        return options.ciResponse;
      if (
        joined ===
          "api --paginate --slurp repos/owner/repo/issues/7/comments?per_page=100" &&
        options.commentsResponse !== undefined
      ) {
        return options.commentsResponse;
      }
      const response = await fixture.runner.run(request);
      if (
        args[0] === "run" &&
        args[1] === "view" &&
        args.includes("--json") &&
        options.ciRunStatus !== undefined
      ) {
        const run = JSON.parse(response.stdout) as Record<string, unknown>;
        return result(
          JSON.stringify({
            ...run,
            status: options.ciRunStatus,
            conclusion: null,
          }),
        );
      }
      if (joined === "api repos/owner/repo/pulls/7") {
        prReads += 1;
        const pull = JSON.parse(response.stdout) as Record<string, unknown>;
        if (options.prBody !== undefined) pull.body = options.prBody;
        if (prReads === options.moveHeadAtRead)
          pull.head = { sha: "f".repeat(40), ref: "feature" };
        return result(JSON.stringify(pull));
      }
      return response;
    });
    const environment = {
      cwd: root,
      runner,
      clock: { now: () => new Date("2026-08-19T09:59:59.000Z") },
    };
    const build = (action: "prepare" | "sync") =>
      executeCommand(
        [
          "build",
          action,
          "--issue",
          "9",
          "--pr",
          "7",
          "--lane-nonce",
          "11111111-1111-4111-8111-111111111111",
        ],
        environment,
      );
    const ciFindings = (
      sha = headSha,
      laneNonce = "11111111-1111-4111-8111-111111111111",
    ) =>
      executeCommand(
        [
          "build",
          "ci-findings",
          "--issue",
          "9",
          "--pr",
          "7",
          "--lane-nonce",
          laneNonce,
          "--sha",
          sha,
        ],
        environment,
      );
    const write = async (summary: string, dryRun = false) => {
      const evidencePath = path.join(root, "evidence.json");
      await writeFile(evidencePath, JSON.stringify(fixture.verification));
      return await executeCommand(
        [
          "verify",
          "write",
          "--pr",
          "7",
          "--evidence",
          evidencePath,
          "--lane-nonce",
          "11111111-1111-4111-8111-111111111111",
          "--summary",
          summary,
          ...(dryRun ? ["--dry-run"] : []),
        ],
        environment,
      );
    };
    return {
      ...fixture,
      options,
      config,
      prepare: () => build("prepare"),
      sync: () => build("sync"),
      write,
      ciFindings,
      requests: runner.requests,
    };
  }

  it.each(["status:planned", "status:scheduled"])(
    "prepares and synchronizes a builder from %s with a configured planned alias",
    async (label) => {
      const f = await repairFixture(
        { lifecycle: { statusAliases: { scheduled: "planned" } } },
        label,
      );
      expect(await f.prepare()).toMatchObject({ ok: true, code: "OK" });
      expect(await f.sync()).toMatchObject({
        ok: true,
        code: "OK",
        data: { sha: headSha, idempotent: true },
      });
    },
  );

  it.each(["present", "empty", "unreadable"] as const)(
    "reads %s CI through the claimed builder CLI at the exact PR head",
    async (state) => {
      const f = await repairFixture();
      f.options.ciResponse = result(
        JSON.stringify([
          {
            check_runs:
              state === "empty"
                ? []
                : [
                    {
                      id: 91,
                      name: "Validate",
                      status: "completed",
                      conclusion: "failure",
                      details_url:
                        "https://github.com/owner/repo/actions/runs/55/job/91",
                    },
                  ],
          },
        ]),
      );
      f.options.ciJobsResponse = result(
        JSON.stringify([
          {
            jobs: [
              {
                id: 91,
                run_id: 55,
                head_sha: headSha,
                name: "Validate",
                steps: [
                  {
                    number: 2,
                    name: "pnpm validate",
                    status: "completed",
                    conclusion: "failure",
                  },
                ],
              },
            ],
          },
        ]),
      );
      f.options.ciLogResponse =
        state === "unreadable"
          ? result("", 1, "gh: Not Found (HTTP 404)")
          : result(
              "Validate\tpnpm validate\tunsupported CLI command handoff claim",
            );
      expect(await f.ciFindings()).toMatchObject({
        ok: true,
        data: {
          issue: 9,
          pr: 7,
          sha: headSha,
          ciFindings: { state, sha: headSha },
        },
      });
    },
  );

  it("reads CI before synchronization without adopting or mutating local commits", async () => {
    const f = await repairFixture();
    f.options.diverged = true;
    f.options.localSha = "e".repeat(40);
    expect(await f.ciFindings()).toMatchObject({
      ok: true,
      data: { ciFindings: { state: "empty" } },
    });
    expect(
      f.requests.filter(
        (request) =>
          request.command === "git" &&
          ["fetch", "merge", "merge-base", "cat-file"].includes(
            request.args?.[0] ?? "",
          ),
      ),
    ).toEqual([]);
  });

  it.each([
    { sha: "invalid", code: "INVALID_INPUT" },
    { sha: "f".repeat(40), code: "STALE" },
  ] as const)(
    "rejects a nonmatching CI target: $code",
    async ({ sha, code }) => {
      const f = await repairFixture();
      await expect(f.ciFindings(sha)).rejects.toMatchObject({
        outcome: { code },
      });
    },
  );

  it("stops the CI read when the PR moves during collection", async () => {
    const f = await repairFixture();
    f.options.moveHeadAtRead = 3;
    await expect(f.ciFindings()).rejects.toMatchObject({
      outcome: { code: "STALE" },
    });
  });

  it("rejects CI reads outside the claimed issue's PR", async () => {
    const f = await repairFixture();
    const build = decodeArtifact(f.comments[0]!.body, "build-record")!;
    f.options.prBody = encodeArtifact("build-record", { ...build, issue: 10 });
    await expect(f.ciFindings()).rejects.toMatchObject({
      outcome: { code: "BLOCKED" },
    });
  });

  it("requires the unique live builder claim for a CI read", async () => {
    const f = await repairFixture();
    await expect(
      f.ciFindings(headSha, "99999999-9999-4999-8999-999999999999"),
    ).rejects.toMatchObject({ outcome: { code: "UNAUTHORIZED" } });
  });

  it("returns the latest current trusted verdict per namespace with untrusted summaries", async () => {
    const f = await repairFixture();
    const original = decodeArtifact(f.comments[2]!.body, "review-verdict")!;
    const verdict = {
      ...original,
      verdict: "request-changes" as const,
      summary: "Add a regression test",
    };
    f.comments.push(
      {
        ...f.comments[2]!,
        id: 5,
        body: encodeArtifact("review-verdict", {
          ...verdict,
          namespace: "control",
          summary: "Check the brief",
        }),
      },
      {
        ...f.comments[2]!,
        id: 4,
        body: encodeArtifact("review-verdict", verdict),
      },
    );
    f.options.localSha = "e".repeat(40);
    const prepared = await f.prepare();
    expect(prepared).toMatchObject({
      ok: true,
      code: "OK",
      data: {
        sha: f.options.localSha,
        setup: { state: "not-configured" },
        untrustedContract: { title: "Original issue" },
        ciFindings: { state: "empty", sha: headSha, failures: [] },
        repair: {
          pr: 7,
          publishedHeadSha: headSha,
          localHeadSha: f.options.localSha,
          state: "committed-unpushed",
          commits: [{ sha: f.options.localSha, subject: "Inherited repair" }],
        },
      },
    });
    expect(prepared).toMatchObject({
      data: {
        reviewVerdicts: [
          {
            sha: headSha,
            policySha: baseSha,
            configDigest: configDigest(f.config),
            namespace: "source",
            actor: "reviewer",
            verdict: "request-changes",
            untrustedSummary: "Add a regression test",
          },
          {
            sha: headSha,
            policySha: baseSha,
            configDigest: configDigest(f.config),
            namespace: "control",
            actor: "reviewer",
            verdict: "request-changes",
            untrustedSummary: "Check the brief",
          },
        ],
      },
    });
  });

  it("keeps an equal repair head distinct from inherited local commits", async () => {
    const f = await repairFixture();
    expect(await f.prepare()).toMatchObject({
      data: {
        repair: {
          publishedHeadSha: headSha,
          localHeadSha: headSha,
          state: "at-pr-head",
          commits: [],
        },
      },
    });
  });

  it("passes unreadable CI through preparation instead of claiming no failures", async () => {
    const f = await repairFixture();
    f.options.ciResponse = result("", 1, "gh: Forbidden (HTTP 403)");
    expect(await f.prepare()).toMatchObject({
      ok: true,
      data: {
        ciFindings: {
          state: "unreadable",
          sha: headSha,
          reason: "UNAUTHORIZED: GitHub CLI request failed",
          failures: [],
        },
      },
    });
  });

  it.each(["prepare", "ciFindings"] as const)(
    "keeps %s available when a failed check's sibling jobs are still running",
    async (command) => {
      const f = await repairFixture();
      f.options.ciRunStatus = "in_progress";
      f.options.ciResponse = result(
        JSON.stringify([
          {
            check_runs: [
              {
                id: 91,
                name: "Validate",
                status: "completed",
                conclusion: "failure",
                details_url:
                  "https://github.com/owner/repo/actions/runs/55/job/91",
              },
              {
                id: 92,
                name: "Sibling job",
                status: "in_progress",
                conclusion: null,
                details_url:
                  "https://github.com/owner/repo/actions/runs/55/job/92",
              },
            ],
          },
        ]),
      );
      const outcome = await f[command]();
      expect(outcome).toMatchObject({
        ok: true,
        code: "OK",
        data: {
          ciFindings: {
            state: "unreadable",
            sha: headSha,
            failures: [
              {
                id: 91,
                name: "Validate",
                runId: 55,
                state: "unreadable",
                reason:
                  "GITHUB_FAILURE: CI workflow is not completed; failing step logs are not yet available",
              },
            ],
          },
        },
      });
      if (command === "prepare")
        expect(outcome).toMatchObject({
          data: { reviewVerdicts: [{ verdict: "approve" }] },
        });
      expect(
        f.requests.some((request) => request.args?.includes("--log-failed")),
      ).toBe(false);
    },
  );

  it("names operator recovery instead of adopting a non-descendant repair head", async () => {
    const f = await repairFixture();
    f.options.localSha = "e".repeat(40);
    f.options.diverged = true;
    await expect(f.prepare()).rejects.toMatchObject({
      outcome: {
        code: "OPERATE_RECOVER_REQUIRED",
        data: {
          localHeadSha: f.options.localSha,
          publishedHeadSha: headSha,
          recovery: {
            argv: ["agent-pipeline", "operate", "recover", "--issue", "9"],
          },
        },
      },
    });
  });

  it("orders verdicts by comment time before ID and keeps a later approval", async () => {
    const f = await repairFixture();
    const original = f.comments[2]!;
    const verdict = decodeArtifact(original.body, "review-verdict")!;
    f.comments.push({
      ...original,
      id: 99,
      created_at: "2026-08-19T10:00:00.000Z",
      body: encodeArtifact("review-verdict", {
        ...verdict,
        verdict: "request-changes",
      }),
    });
    expect(await f.prepare()).toMatchObject({
      data: { reviewVerdicts: [{ verdict: "approve" }] },
    });
  });

  it.each([
    { sha: "f".repeat(40) },
    { policySha: "f".repeat(40) },
    { configDigest: "f".repeat(64) },
    { actor: "other-reviewer" },
  ])(
    "excludes verdicts with stale or mismatched binding %j",
    async (change) => {
      const f = await repairFixture();
      const comment = f.comments[2]!;
      const verdict = decodeArtifact(comment.body, "review-verdict")!;
      comment.body = encodeArtifact("review-verdict", {
        ...verdict,
        ...change,
      });
      expect(await f.prepare()).toMatchObject({
        data: { reviewVerdicts: [] },
      });
    },
  );

  it("does not trust findings posted by an unauthorized actor", async () => {
    const f = await repairFixture();
    f.comments[2]!.user.login = "outsider";
    f.comments[2]!.body = "<!-- agent-pipeline:review-verdict:v1\ninvalid\n-->";
    expect(await f.prepare()).toMatchObject({
      data: { reviewVerdicts: [] },
    });
  });

  it("reads request-changes in shared-login repair mode", async () => {
    const config = testConfig();
    const f = await repairFixture({
      authentication: { mode: "shared-login" },
      roles: { ...config.roles, reviewers: ["builder"] },
    });
    const comment = f.comments[2]!;
    const verdict = decodeArtifact(comment.body, "review-verdict")!;
    comment.body = encodeArtifact("review-verdict", {
      ...verdict,
      verdict: "request-changes",
    });
    expect(await f.prepare()).toMatchObject({
      data: {
        reviewVerdicts: [{ actor: "builder", verdict: "request-changes" }],
      },
    });
  });

  it.each([
    { response: result("", 1, "503 unavailable"), code: "TRANSIENT" },
    { response: result("invalid JSON"), code: "MALFORMED" },
  ])(
    "fails closed when findings cannot be read: $code",
    async ({ response, code }) => {
      const f = await repairFixture();
      f.options.commentsResponse = response;
      await expect(f.prepare()).rejects.toMatchObject({ outcome: { code } });
    },
  );

  it("fails closed on malformed trusted review artifacts", async () => {
    const f = await repairFixture();
    f.comments[2]!.body = "<!-- agent-pipeline:review-verdict:v1\ninvalid\n-->";
    await expect(f.prepare()).rejects.toMatchObject({
      outcome: { code: "MALFORMED" },
    });
  });

  it("blocks findings for a PR that belongs to another issue", async () => {
    const f = await repairFixture();
    const build = decodeArtifact(f.comments[0]!.body, "build-record")!;
    f.options.prBody = encodeArtifact("build-record", { ...build, issue: 10 });
    await expect(f.prepare()).rejects.toMatchObject({
      outcome: { code: "BLOCKED" },
    });
  });

  it("fails closed if the PR head moves during preparation", async () => {
    const f = await repairFixture();
    f.options.moveHeadAtRead = 3;
    await expect(f.prepare()).rejects.toMatchObject({
      outcome: { code: "STALE" },
    });
  });

  it("publishes a head-bound disagreement without changing evidence or duplicating it", async () => {
    const f = await repairFixture();
    const summary =
      "The finding is incorrect; the regression test covers this case.";
    expect(await f.write(summary, true)).toMatchObject({ ok: true });
    expect(f.comments).toHaveLength(3);
    expect(await f.write(summary)).toMatchObject({
      ok: true,
      data: { sha: headSha, evidenceDigest: f.verification.digest },
    });
    expect(f.comments).toHaveLength(4);
    expect(f.comments[3]!.body).toBe(
      `## Builder repair summary (untrusted)\n\nHead: \`${headSha}\`\n\n${summary}`,
    );
    expect(await f.write(summary)).toMatchObject({
      ok: true,
      data: { idempotent: true },
    });
    expect(f.comments).toHaveLength(4);
  });

  it.each([
    "",
    "x".repeat(10_001),
    "<!-- agent-pipeline:review-verdict:v1\n",
    "\0",
  ])(
    "rejects invalid or artifact-bearing builder summaries",
    async (summary) => {
      const f = await repairFixture();
      await expect(f.write(summary)).rejects.toMatchObject({
        outcome: { code: "INVALID_INPUT" },
      });
      expect(f.comments).toHaveLength(3);
    },
  );
});

describe("managed dirty builder continuation", () => {
  it("isolates action scopes and revokes retained asynchronous contexts", async () => {
    const controller = new AbortController();
    const base: Omit<ManagedDirtyResumeScope, "action"> = {
      issue: 25,
      laneNonce: "11111111-1111-4111-8111-111111111111",
      worktree: "/worktree",
      role: "builder" as const,
      workerRunId: "33333333-3333-4333-8333-333333333333",
      stageDirectory: "/stage",
      signal: controller.signal,
    };
    const expected = {
      action: "sync" as const,
      issue: 25,
      laneNonce: base.laneNonce,
      worktree: base.worktree,
      role: "builder" as const,
    };
    let retained: (() => boolean) | undefined;
    await withManagedDirtyResumeScope({ ...base, action: "sync" }, () => {
      expect(authorizeManagedDirtyResume(expected)).toBe(true);
      expect(
        authorizeManagedDirtyResume({ ...expected, action: "prepare" }),
      ).toBe(false);
      expect(authorizeManagedDirtyResume({ ...expected, issue: 26 })).toBe(
        false,
      );
      expect(
        authorizeManagedDirtyResume({ ...expected, laneNonce: "other" }),
      ).toBe(false);
      expect(
        authorizeManagedDirtyResume({ ...expected, worktree: "/other" }),
      ).toBe(false);
      retained = () => authorizeManagedDirtyResume(expected);
      return Promise.resolve();
    });
    const wrongRoleScope = {
      ...base,
      action: "sync",
      role: "reviewer",
    } as unknown as ManagedDirtyResumeScope;
    await withManagedDirtyResumeScope(wrongRoleScope, () =>
      Promise.resolve(
        expect(authorizeManagedDirtyResume(expected)).toBe(false),
      ),
    );
    expect(authorizeManagedDirtyResume(expected)).toBe(false);
    expect(retained!()).toBe(false);
    controller.abort();
    await withManagedDirtyResumeScope({ ...base, action: "sync" }, () =>
      Promise.resolve(
        expect(authorizeManagedDirtyResume(expected)).toBe(false),
      ),
    );
    const concurrent = await Promise.all([
      withManagedDirtyResumeScope(
        {
          ...base,
          action: "sync",
          signal: new AbortController().signal,
        },
        () => Promise.resolve(authorizeManagedDirtyResume(expected)),
      ),
      withManagedDirtyResumeScope(
        { ...base, action: "prepare", signal: new AbortController().signal },
        () => Promise.resolve(authorizeManagedDirtyResume(expected)),
      ),
    ]);
    expect(concurrent).toEqual([true, false]);
  });

  async function dirtyLaneFixture(
    name: string,
    config: PipelineConfig,
    trackedFiles: Record<string, string> = {},
  ) {
    const root = await workspace(name);
    directories.push(root);
    const nodeRunner = new NodeProcessRunner();
    const laneNonce = "11111111-1111-4111-8111-111111111111";
    const tokenNonce = "22222222-2222-4222-8222-222222222222";
    const branch = `agent-pipeline/issue-25-${laneNonce.slice(0, 8)}`;
    const git = async (args: string[]) => {
      const response = await nodeRunner.run({
        command: "git",
        args,
        cwd: root,
      });
      if (response.exitCode !== 0) throw new Error(response.stderr);
      return response.stdout.trim();
    };
    await git(["init", "--quiet", "--initial-branch=main"]);
    await git(["config", "user.name", "Fixture"]);
    await git(["config", "user.email", "fixture@example.invalid"]);
    await git(["remote", "add", "origin", "https://github.com/owner/repo.git"]);
    await writeFile(
      path.join(root, ".agent-pipeline.yml"),
      configToYaml(config),
    );
    for (const [file, content] of Object.entries(trackedFiles)) {
      await writeFile(path.join(root, file), content);
    }
    await git(["add", ".agent-pipeline.yml", ...Object.keys(trackedFiles)]);
    await git(["commit", "--quiet", "--message", "trusted base"]);
    const base = await git(["rev-parse", "HEAD"]);
    await git(["switch", "--quiet", "--create", branch]);
    await mkdir(path.join(root, "src"));
    await writeFile(
      path.join(root, "src", "resumed.ts"),
      "export const resumed = true;\n",
    );
    const claim = ClaimRecordSchema.parse({
      version: 2,
      kind: "claim",
      action: "acquire",
      issue: 25,
      actor: "builder",
      laneNonce,
      tokenNonce,
      createdAt: "2026-09-10T16:00:00.000Z",
      expiresAt: "2026-09-10T16:15:00.000Z",
      policySha: base,
      configDigest: configDigest(config),
    });
    const runner = new RoutingRunner(async (request) => {
      const args = request.args ?? [];
      if (request.command === process.execPath) {
        return await nodeRunner.run(request);
      }
      if (request.command === "git") {
        if (args[0] === "fetch" || args[0] === "push") return result();
        if (args[0] === "ls-remote") {
          return result(
            `${await git(["rev-parse", "HEAD"])}\trefs/heads/${branch}\n`,
          );
        }
        return await nodeRunner.run(request);
      }
      const joined = args.join(" ");
      if (joined === "api repos/owner/repo") {
        return result(JSON.stringify({ default_branch: "main" }));
      }
      if (joined === "api repos/owner/repo/commits/main") {
        return result(JSON.stringify({ sha: base }));
      }
      if (
        joined ===
        `api repos/owner/repo/contents/.agent-pipeline.yml?ref=${base}`
      ) {
        return result(
          JSON.stringify({
            type: "file",
            encoding: "base64",
            content: Buffer.from(configToYaml(config)).toString("base64"),
            sha: "e".repeat(40),
          }),
        );
      }
      if (joined === "api user") {
        return result(JSON.stringify({ login: "builder", id: 25 }));
      }
      if (joined === "api repos/owner/repo/issues/25") {
        return result(
          JSON.stringify({
            number: 25,
            title: "Resume work",
            body: "",
            state: "open",
            user: { login: "operator" },
            labels: ["status:claimed"],
          }),
        );
      }
      if (
        joined ===
        "api --paginate --slurp repos/owner/repo/issues/25/comments?per_page=100"
      ) {
        return result(
          JSON.stringify([
            [
              {
                id: 1,
                body: encodeArtifact("claim", claim),
                created_at: claim.createdAt,
                user: { login: "builder" },
              },
            ],
          ]),
        );
      }
      throw new Error(`Unexpected request: ${request.command} ${joined}`);
    });
    return { root, base, branch, laneNonce, runner };
  }

  it("resumes a matching dirty lane through sync, preparation, commit, verification, and publication", async () => {
    const config = policyConfig({ commands: {} });
    const { root, base, branch, laneNonce, runner } = await dirtyLaneFixture(
      "managed-dirty-builder",
      config,
      { ".gitignore": "packages/cli/test/.work/\n" },
    );
    const scratch = path.join(
      root,
      "packages",
      "cli",
      "test",
      ".work",
      "interrupted",
    );
    await mkdir(scratch, { recursive: true });
    await writeFile(path.join(scratch, "scratch.txt"), "left behind\n");
    const workerRunId = "33333333-3333-4333-8333-333333333333";
    const spoofedEnvironment: Record<string, string> = {
      AGENT_PIPELINE_MANAGED_DIRTY_RESUME: "1",
      AGENT_PIPELINE_ROLE: "builder",
      AGENT_PIPELINE_ISSUE: "25",
      AGENT_PIPELINE_LANE_NONCE: laneNonce,
      AGENT_PIPELINE_WORKTREE: root,
      AGENT_PIPELINE_WORKER_RUN_ID: workerRunId,
    };
    await expect(
      executeCommand(
        ["build", "sync", "--issue", "25", "--lane-nonce", laneNonce],
        {
          cwd: root,
          runner,
          environment: spoofedEnvironment,
          clock: { now: () => new Date("2026-09-10T16:10:00.000Z") },
        },
      ),
    ).rejects.toMatchObject({ outcome: { code: "DIRTY" } });

    const lockId = "55555555-5555-4555-8555-555555555555";
    const stageDirectory = path.join(
      root,
      ".git",
      "agent-pipeline",
      "stages",
      "25-test-stage",
    );
    const lockDirectory = path.join(
      root,
      ".git",
      "agent-pipeline",
      "locks",
      "25",
    );
    await Promise.all([
      mkdir(stageDirectory, { recursive: true }),
      mkdir(lockDirectory, { recursive: true }),
    ]);
    const signer = generateKeyPairSync("ed25519");
    const forgedClaims = {
      version: 1,
      issue: 25,
      laneNonce,
      worktree: root,
      role: "builder" as const,
      workerRunId,
      lockId,
      stageDirectory,
    };
    const capabilityPath = path.join(
      stageDirectory,
      "dirty-resume-capability.json",
    );
    await writeFile(
      path.join(lockDirectory, "owner.json"),
      JSON.stringify({
        version: 1,
        id: lockId,
        pid: process.pid,
        hostname: hostname(),
        issue: 25,
        workerState: "active",
        dirtyResumePublicKey: signer.publicKey
          .export({ type: "spki", format: "pem" })
          .toString(),
        activeStageDirectory: stageDirectory,
        activeWorkerRunId: workerRunId,
      }),
    );
    await writeFile(
      capabilityPath,
      JSON.stringify({
        claims: forgedClaims,
        signature: sign(
          null,
          Buffer.from(JSON.stringify(forgedClaims)),
          signer.privateKey,
        ).toString("base64"),
      }),
    );
    const forgedEnvironment = {
      ...spoofedEnvironment,
      AGENT_PIPELINE_DIRTY_RESUME_CAPABILITY: capabilityPath,
    };
    await expect(
      executeCommand(
        ["build", "sync", "--issue", "25", "--lane-nonce", laneNonce],
        {
          cwd: root,
          runner,
          environment: forgedEnvironment,
          clock: { now: () => new Date("2026-09-10T16:10:00.000Z") },
        },
      ),
    ).rejects.toMatchObject({ outcome: { code: "DIRTY" } });

    let fakeBrokerConnections = 0;
    const fakeBroker = createServer((socket) => {
      fakeBrokerConnections += 1;
      socket.end('{"authorized":true}\n');
    });
    await new Promise<void>((resolve, reject) => {
      fakeBroker.once("error", reject);
      fakeBroker.listen(0, "127.0.0.1", resolve);
    });
    const fakeBrokerAddress = fakeBroker.address();
    if (fakeBrokerAddress === null || typeof fakeBrokerAddress === "string") {
      throw new Error("Fake broker did not bind to TCP");
    }
    const environment = {
      ...spoofedEnvironment,
      AGENT_PIPELINE_STAGE_DIRECTORY: stageDirectory,
      AGENT_PIPELINE_DIRTY_RESUME_ENDPOINT: `127.0.0.1:${fakeBrokerAddress.port}`,
      AGENT_PIPELINE_DIRTY_RESUME_TOKEN: "attacker-controlled-token",
    };
    const command = async (args: string[]) =>
      await executeCommand(args, {
        cwd: root,
        runner,
        environment,
        clock: { now: () => new Date("2026-09-10T16:10:00.000Z") },
      });
    try {
      await expect(
        command(["build", "sync", "--issue", "25", "--lane-nonce", laneNonce]),
      ).rejects.toMatchObject({ outcome: { code: "DIRTY" } });
      expect(fakeBrokerConnections).toBe(0);
    } finally {
      await new Promise<void>((resolve, reject) => {
        fakeBroker.close((error) => {
          if (error === undefined) resolve();
          else reject(error);
        });
      });
    }

    const scope = {
      issue: 25,
      laneNonce,
      worktree: root,
      role: "builder" as const,
      workerRunId,
      stageDirectory,
      signal: new AbortController().signal,
    };

    await expect(
      withManagedDirtyResumeScope(
        { ...scope, action: "sync" },
        async () =>
          await command([
            "build",
            "sync",
            "--issue",
            "25",
            "--lane-nonce",
            laneNonce,
          ]),
      ),
    ).resolves.toMatchObject({ data: { branch, idempotent: true } });
    await expect(
      withManagedDirtyResumeScope(
        { ...scope, action: "prepare" },
        async () =>
          await command([
            "build",
            "prepare",
            "--issue",
            "25",
            "--lane-nonce",
            laneNonce,
          ]),
      ),
    ).resolves.toMatchObject({ data: { branch, sha: base } });
    await expect(
      command([
        "build",
        "commit",
        "--issue",
        "25",
        "--lane-nonce",
        laneNonce,
        "--paths",
        "src/resumed.ts",
        "--message",
        "Resume dirty builder worktree",
      ]),
    ).resolves.toMatchObject({ data: { paths: ["src/resumed.ts"] } });
    const verification = await command([
      "verify",
      "commands",
      "--issue",
      "25",
      "--lane-nonce",
      laneNonce,
    ]);
    expect(verification).toMatchObject({
      data: { evidence: { issue: 25, commands: [] } },
    });
    await expect(
      command(["build", "push", "--issue", "25", "--lane-nonce", laneNonce]),
    ).resolves.toMatchObject({ data: { branch } });
  });

  it("returns the push rejection and changed workflow names from build push", async () => {
    const config = policyConfig({ commands: {} });
    const fixture = await dirtyLaneFixture("push-workflow-rejection", config);
    const workflow = ".github/workflows/ci.yml";
    await mkdir(path.join(fixture.root, ".github", "workflows"), {
      recursive: true,
    });
    await writeFile(path.join(fixture.root, workflow), "name: CI\n");
    const stderr = `remote: refusing to allow a Personal Access Token to create or update workflow \`${workflow}\` without \`workflow\` scope`;
    const runner = new RoutingRunner(async (request) =>
      request.command === "git" && request.args?.[0] === "push"
        ? result("", 1, stderr)
        : await fixture.runner.run(request),
    );
    const command = async (args: string[]) =>
      await executeCommand(args, {
        cwd: fixture.root,
        runner,
        clock: { now: () => new Date("2026-09-10T16:10:00.000Z") },
      });
    await command([
      "build",
      "commit",
      "--issue",
      "25",
      "--lane-nonce",
      fixture.laneNonce,
      "--paths",
      `src/resumed.ts,${workflow}`,
      "--message",
      "Add workflow fixture",
    ]);
    await expect(
      command([
        "build",
        "push",
        "--issue",
        "25",
        "--lane-nonce",
        fixture.laneNonce,
      ]),
    ).rejects.toMatchObject({
      outcome: {
        ok: false,
        code: "GIT_FAILURE",
        message: `Git push failed: the token lacks the workflow scope required to create or update workflow files: ${workflow}`,
        data: { exitCode: 1, stderr, workflowFiles: [workflow] },
      },
    });
    expect(
      runner.requests.filter((request) => request.args?.[0] === "push"),
    ).toHaveLength(1);
    expect(
      runner.requests.some((request) => request.args?.[0] === "ls-remote"),
    ).toBe(false);
  });

  function setupConfig(script: string): PipelineConfig {
    return policyConfig({
      commands: {},
      worktreeSetup: {
        run: [process.execPath, "-e", script],
        paths: [".gitignore"],
        timeoutSeconds: 30,
      },
    });
  }

  function dirtyPrepare(
    root: string,
    laneNonce: string,
    runner: RoutingRunner,
  ) {
    return withManagedDirtyResumeScope(
      {
        action: "prepare",
        issue: 25,
        laneNonce,
        worktree: root,
        role: "builder",
        workerRunId: "33333333-3333-4333-8333-333333333333",
        stageDirectory: path.join(
          root,
          ".git",
          "agent-pipeline",
          "stages",
          "25",
        ),
        signal: new AbortController().signal,
      },
      async () =>
        await executeCommand(
          ["build", "prepare", "--issue", "25", "--lane-nonce", laneNonce],
          {
            cwd: root,
            runner,
            clock: { now: () => new Date("2026-09-10T16:10:00.000Z") },
          },
        ),
    );
  }

  it("runs missing worktree setup during a dirty resume without touching resumed changes", async () => {
    const { root, base, laneNonce, runner } = await dirtyLaneFixture(
      "managed-dirty-setup",
      setupConfig(
        "require('node:fs').mkdirSync('node_modules',{recursive:true});require('node:fs').writeFileSync('node_modules/.prepared','ready')",
      ),
      { ".gitignore": "node_modules/\n" },
    );

    await expect(dirtyPrepare(root, laneNonce, runner)).resolves.toMatchObject({
      data: { sha: base, setup: { state: "completed" } },
    });
    await expect(
      readFile(path.join(root, "node_modules", ".prepared"), "utf8"),
    ).resolves.toBe("ready");
    await expect(
      readFile(path.join(root, "src", "resumed.ts"), "utf8"),
    ).resolves.toBe("export const resumed = true;\n");
    await expect(dirtyPrepare(root, laneNonce, runner)).resolves.toMatchObject({
      data: { setup: { state: "reused" } },
    });
  });

  it.each([
    [
      "modifies a resumed file",
      "require('node:fs').writeFileSync('src/resumed.ts','export const resumed = false;\\n')",
    ],
    [
      "adds an unignored file",
      "require('node:fs').writeFileSync('src/extra.ts','export {};\\n')",
    ],
    [
      "deletes a resumed file",
      "require('node:fs').rmSync('src/resumed.ts',{force:true})",
    ],
  ])(
    "fails closed without a setup marker when dirty-resume setup %s",
    async (_case, script) => {
      const { root, laneNonce, runner } = await dirtyLaneFixture(
        "managed-dirty-setup-mutation",
        setupConfig(script),
        { ".gitignore": "node_modules/\n" },
      );

      await expect(dirtyPrepare(root, laneNonce, runner)).rejects.toMatchObject(
        {
          outcome: {
            code: "DIRTY",
            message: "Worktree setup changed the resumed builder changes",
          },
        },
      );
      await expect(
        dirtyPrepare(root, laneNonce, runner),
      ).resolves.toMatchObject({ data: { setup: { state: "completed" } } });
    },
  );
});

describe("compact claim lifecycle commands", () => {
  const lane = "11111111-1111-4111-8111-111111111111";
  const otherLane = "22222222-2222-4222-8222-222222222222";
  const commentListRequest =
    "api --paginate --slurp repos/owner/repo/issues/9/comments?per_page=100";

  async function fixture(
    config = policyConfig(),
    initialLabels = ["status:ready-for-agent"],
  ) {
    const root = await workspace("compact-claims");
    directories.push(root);
    let time = Date.parse("2026-08-19T10:00:00.000Z");
    let labels = initialLabels;
    const comments: Array<{
      id: number;
      body: string;
      created_at: string;
      updated_at: string;
      user: { login: string };
    }> = [];
    const hooks: {
      beforeList?: () => void;
      beforePatch?: () => void;
      beforeRead?: () => void;
    } = {};
    const runner = new RoutingRunner((request) => {
      const policy = policyRoute(request, config);
      if (policy !== undefined) return policy;
      const args = request.args ?? [];
      const joined = args.join(" ");
      if (joined === "api user") return result('{"login":"builder"}');
      if (joined === "api repos/owner/repo/issues/9") {
        return result(
          JSON.stringify({
            number: 9,
            title: "Issue",
            body: "",
            state: "open",
            user: { login: "reporter" },
            labels,
          }),
        );
      }
      if (args.includes("PUT") && joined.includes("/issues/9/labels")) {
        labels = (JSON.parse(request.input ?? "{}") as { labels: string[] })
          .labels;
        return result(JSON.stringify(labels));
      }
      if (joined === commentListRequest) {
        hooks.beforeList?.();
        return result(JSON.stringify([comments]));
      }
      if (args.includes("POST") && joined.includes("/issues/9/comments")) {
        const body = (JSON.parse(request.input ?? "{}") as { body: string })
          .body;
        const comment = {
          id: comments.length + 1,
          body,
          created_at: new Date(time).toISOString(),
          updated_at: new Date(time).toISOString(),
          user: { login: "builder" },
        };
        comments.push(comment);
        return result(JSON.stringify(comment));
      }
      const match = /issues\/comments\/(\d+)/.exec(joined);
      if (match !== null) {
        const comment = comments.find((entry) => entry.id === Number(match[1]));
        if (comment === undefined) throw new Error("Missing fixture comment");
        if (args.includes("PATCH")) {
          hooks.beforePatch?.();
          comment.body = (
            JSON.parse(request.input ?? "{}") as { body: string }
          ).body;
          comment.updated_at = new Date(time).toISOString();
        } else {
          hooks.beforeRead?.();
        }
        return result(JSON.stringify(comment));
      }
      throw new Error(`Unexpected request: ${request.command} ${joined}`);
    });
    const state = () =>
      resolveClaimState(
        comments.map((comment) => ({
          id: comment.id,
          body: comment.body,
          author: comment.user.login,
          createdAt: comment.created_at,
          updatedAt: comment.updated_at,
        })),
        9,
        config,
        baseSha,
        configDigest(config),
        new Date(time),
      );
    const addRelease = () => {
      const acquire = decodeArtifact(comments[0]!.body, "claim");
      if (acquire?.action !== "acquire")
        throw new Error("Missing fixture acquisition");
      const createdAt = new Date(time).toISOString();
      comments.push({
        id: comments.length + 1,
        body: encodeArtifact("claim", {
          ...acquire,
          action: "release",
          createdAt,
        }),
        created_at: createdAt,
        updated_at: createdAt,
        user: { login: "builder" },
      });
    };
    const run = (
      action: string,
      laneNonce = lane,
      extra: string[] = [],
      overrideRunner = runner,
      clockOffsetMs = 0,
    ) =>
      executeCommand(
        ["claim", action, "--issue", "9", "--lane-nonce", laneNonce, ...extra],
        {
          cwd: root,
          runner: overrideRunner,
          clock: { now: () => new Date(time + clockOffsetMs) },
        },
      );
    return {
      runner,
      comments,
      hooks,
      state,
      addRelease,
      run,
      labels: () => labels,
      advance: (seconds: number) => {
        time += seconds * 1_000;
      },
    };
  }

  it("claims an aliased ready issue and releases back to exactly the aliased label", async () => {
    const f = await fixture(
      policyConfig({
        lifecycle: { statusAliases: { ready: "ready-for-agent" } },
      }),
      ["type:bug", "status:ready"],
    );
    await expect(f.run("acquire")).resolves.toMatchObject({ ok: true });
    expect(f.labels()).toEqual(["type:bug", "status:claimed"]);
    f.advance(1);
    await expect(f.run("release")).resolves.toMatchObject({ ok: true });
    expect(f.labels()).toEqual(["type:bug", "status:ready"]);
    await expect(f.run("release")).resolves.toMatchObject({
      data: { idempotent: true },
    });
    expect(f.labels()).toEqual(["type:bug", "status:ready"]);
  });

  it("refuses to claim an alias combined with its canonical label", async () => {
    const f = await fixture(
      policyConfig({
        lifecycle: { statusAliases: { ready: "ready-for-agent" } },
      }),
      ["status:ready", "status:ready-for-agent"],
    );
    await expect(f.run("acquire")).rejects.toMatchObject({
      outcome: { code: "MALFORMED" },
    });
    expect(f.comments).toEqual([]);
    expect(
      f.runner.requests.some((request) => request.args?.includes("PUT")),
    ).toBe(false);
  });

  it("bounds repeated runs to three readable comments per run, independent of heartbeat count", async () => {
    const f = await fixture();
    for (let run = 0; run < 4; run += 1) {
      await expect(f.run("acquire")).resolves.toMatchObject({ ok: true });
      const acquisition = f.comments.at(-1)!;
      const originalBody = acquisition.body;
      await expect(f.run("acquire")).resolves.toMatchObject({
        data: { idempotent: true },
      });
      for (let heartbeat = 1; heartbeat <= 40; heartbeat += 1) {
        f.advance(60);
        await expect(f.run("renew")).resolves.toMatchObject({
          ok: true,
          data: {
            claim: {
              commentId: acquisition.id,
              renewalCount: heartbeat,
            },
          },
        });
      }
      expect(acquisition.body).toBe(originalBody);
      f.advance(1);
      await expect(f.run("release")).resolves.toMatchObject({ ok: true });
      await expect(f.run("release")).resolves.toMatchObject({
        data: { idempotent: true },
      });
      expect(f.comments).toHaveLength((run + 1) * 3);
      f.advance(1);
    }
    expect(
      f.comments.every((comment) => comment.body.startsWith("Claim ")),
    ).toBe(true);
    expect(
      f.runner.requests.filter(
        (request) =>
          request.args?.includes("POST") &&
          request.args.some((arg) => arg.endsWith("/comments")),
      ),
    ).toHaveLength(12);
    expect(
      f.runner.requests.filter((request) => request.args?.includes("PATCH")),
    ).toHaveLength(156);
    await expect(f.run("status")).resolves.toMatchObject({
      data: {
        winner: undefined,
        lapsed: [],
        abandoned: false,
        released: f.state().released,
      },
    });
    expect(f.state().released).toHaveLength(4);
  });

  it("refuses lapsed renewal and preserves abandonment until a fresh acquisition", async () => {
    const f = await fixture();
    await f.run("acquire");
    f.advance(60);
    await f.run("renew");
    f.advance(900);
    await expect(f.run("renew")).rejects.toMatchObject({
      outcome: { code: "UNAUTHORIZED" },
    });
    await expect(f.run("status")).resolves.toMatchObject({
      data: { abandoned: true, lapsed: [{ laneNonce: lane }] },
    });
    expect(f.comments).toHaveLength(2);
    await expect(f.run("acquire", otherLane)).resolves.toMatchObject({
      ok: true,
    });
    expect(f.state().live).toMatchObject([{ laneNonce: otherLane }]);
    expect(f.state().lapsed).toMatchObject([{ laneNonce: lane }]);
  });

  it("migrates append-only renewals lazily without editing or deleting legacy history", async () => {
    const f = await fixture();
    await f.run("acquire");
    const acquisition = decodeArtifact(f.comments[0]!.body, "claim");
    if (acquisition?.action !== "acquire")
      throw new Error("Missing fixture acquisition");
    f.advance(840);
    const legacy = {
      ...acquisition,
      createdAt: "2026-08-19T10:14:00.000Z",
      expiresAt: "2026-08-19T10:29:00.000Z",
    };
    f.comments.push({
      id: 2,
      body: encodeArtifact("claim", legacy),
      created_at: legacy.createdAt,
      updated_at: legacy.createdAt,
      user: { login: "builder" },
    });
    const originalBodies = f.comments.map((comment) => comment.body);
    f.advance(840);
    await expect(f.run("renew")).resolves.toMatchObject({
      data: {
        claim: { commentId: 1, renewalCommentId: 3, renewalCount: 1 },
      },
    });
    f.advance(840);
    await f.run("renew");
    expect(f.comments).toHaveLength(3);
    expect(f.comments.slice(0, 2).map((comment) => comment.body)).toEqual(
      originalBodies,
    );
    expect(f.state().live[0]?.expiresAt).toBe("2026-08-19T10:57:00.000Z");
  });

  it("does not write on dry-run, a non-advancing clock, or a competing lane", async () => {
    const f = await fixture();
    await f.run("acquire");
    const before = f.comments.map((comment) => comment.body);
    await expect(f.run("renew")).rejects.toMatchObject({
      outcome: { code: "STALE" },
    });
    await expect(f.run("acquire", otherLane)).rejects.toMatchObject({
      outcome: { code: "CONFLICT" },
    });
    f.advance(60);
    const dryRun = await f.run("renew", lane, ["--dry-run"]);
    expect(dryRun).toMatchObject({ data: { planned: true } });
    expect(f.comments.map((comment) => comment.body)).toEqual(before);
  });

  it("fails closed if the claim lapses during renewal preparation", async () => {
    const f = await fixture();
    await f.run("acquire");
    let lists = 0;
    f.hooks.beforeList = () => {
      lists += 1;
      if (lists === 2) f.advance(900);
    };
    await expect(f.run("renew")).rejects.toMatchObject({
      outcome: { code: "STALE" },
    });
    expect(f.comments).toHaveLength(1);
  });

  it("does not resurrect a release that races an in-flight heartbeat replacement", async () => {
    const f = await fixture();
    await f.run("acquire");
    f.advance(60);
    await f.run("renew");
    f.advance(60);
    f.hooks.beforePatch = f.addRelease;
    await expect(f.run("renew")).rejects.toMatchObject({
      outcome: { code: "UNKNOWN" },
    });
    expect(f.state().live).toEqual([]);
    expect(f.state().lapsed).toEqual([]);
    expect(f.state().released).toHaveLength(1);
  });

  it("refuses an overwritten heartbeat before PATCH", async () => {
    const f = await fixture();
    await f.run("acquire");
    f.advance(60);
    await f.run("renew");
    f.advance(60);
    f.hooks.beforeRead = () => {
      f.comments[1]!.body = `Concurrent edit\n${f.comments[1]!.body}`;
      delete f.hooks.beforeRead;
    };
    await expect(f.run("renew")).rejects.toMatchObject({
      outcome: { code: "STALE" },
    });
    expect(
      f.runner.requests.some((request) => request.args?.includes("PATCH")),
    ).toBe(false);
  });

  it("verifies the complete heartbeat snapshot after replacement", async () => {
    const f = await fixture();
    await f.run("acquire");
    f.advance(60);
    await f.run("renew");
    f.advance(60);
    let lists = 0;
    f.hooks.beforeList = () => {
      lists += 1;
      if (lists === 3) {
        f.comments[1]!.body = `Concurrent edit\n${f.comments[1]!.body}`;
      }
    };
    await expect(f.run("renew")).rejects.toMatchObject({
      outcome: { code: "UNKNOWN" },
    });
    expect(f.comments).toHaveLength(2);
  });

  async function expectTakeoverAfterLapse(
    f: Awaited<ReturnType<typeof fixture>>,
  ) {
    await expect(f.run("status")).resolves.toMatchObject({
      data: { abandoned: true, lapsed: [{ laneNonce: lane }] },
    });
    await expect(f.run("renew")).rejects.toMatchObject({
      outcome: { code: "UNAUTHORIZED" },
    });
    await expect(f.run("release")).rejects.toMatchObject({
      outcome: { code: "UNAUTHORIZED" },
    });
    await expect(f.run("acquire", otherLane)).resolves.toMatchObject({
      ok: true,
    });
    expect(f.state().live).toMatchObject([{ laneNonce: otherLane }]);
    f.advance(60);
    await expect(f.run("renew", otherLane)).resolves.toMatchObject({
      ok: true,
      data: { claim: { laneNonce: otherLane, renewalCount: 1 } },
    });
    await expect(f.run("release", otherLane)).resolves.toMatchObject({
      ok: true,
    });
    expect(f.state()).toMatchObject({
      live: [],
      lapsed: [{ laneNonce: lane, heartbeatOutsideWindow: true }],
      released: [{ laneNonce: otherLane }],
    });
  }

  it("lets a heartbeat write that arrives after the prior expiry lapse without breaking the issue", async () => {
    const f = await fixture();
    await f.run("acquire");
    f.advance(60);
    await f.run("renew");
    f.advance(60);
    f.hooks.beforePatch = () => f.advance(900);
    await expect(f.run("renew")).rejects.toMatchObject({
      outcome: { code: "STALE" },
    });
    delete f.hooks.beforePatch;
    expect(f.comments).toHaveLength(2);
    expect(f.state().lapsed).toMatchObject([
      {
        laneNonce: lane,
        renewalCommentId: 2,
        expiresAt: "2026-08-19T10:15:00.000Z",
        heartbeatOutsideWindow: true,
      },
    ]);
    await expectTakeoverAfterLapse(f);
  });

  it("lets a first heartbeat posted beyond clock skew lapse without breaking the issue", async () => {
    const f = await fixture();
    await f.run("acquire");
    f.advance(60);
    let delayed = false;
    const slowPost = new RoutingRunner((request) => {
      if (!delayed && request.args?.includes("POST")) {
        delayed = true;
        f.advance(60);
      }
      return f.runner.run(request);
    });
    await expect(f.run("renew", lane, [], slowPost)).rejects.toMatchObject({
      outcome: { code: "STALE" },
    });
    expect(f.state().live).toMatchObject([
      {
        laneNonce: lane,
        expiresAt: "2026-08-19T10:15:00.000Z",
        heartbeatOutsideWindow: true,
      },
    ]);
    f.advance(900);
    await expectTakeoverAfterLapse(f);
  });

  it("recovers the claim window when a later renewal lands in time", async () => {
    const f = await fixture();
    await f.run("acquire");
    f.advance(60);
    await f.run("renew");
    f.advance(60);
    f.hooks.beforePatch = () => f.advance(60);
    await expect(f.run("renew")).rejects.toMatchObject({
      outcome: { code: "STALE" },
    });
    delete f.hooks.beforePatch;
    expect(f.state().live).toMatchObject([
      { expiresAt: "2026-08-19T10:15:00.000Z", heartbeatOutsideWindow: true },
    ]);
    f.advance(60);
    await expect(f.run("renew")).resolves.toMatchObject({
      data: {
        claim: { renewalCommentId: 2, expiresAt: "2026-08-19T10:19:00.000Z" },
      },
    });
    expect(f.state().live[0]).not.toHaveProperty("heartbeatOutsideWindow");
    expect(f.comments).toHaveLength(2);
  });

  async function concurrent(
    f: Awaited<ReturnType<typeof fixture>>,
    action: string,
    lanes: string[],
    barrierRequest = commentListRequest,
    clockOffsetsMs: number[] = [],
  ) {
    let reads = 0;
    let unblock: (() => void) | undefined;
    const barrier = new Promise<void>((resolve) => {
      unblock = resolve;
    });
    const runner = new RoutingRunner(async (request) => {
      if (request.args?.join(" ") === barrierRequest && reads < 2) {
        reads += 1;
        const snapshot = await f.runner.run(request);
        if (reads === 2) unblock!();
        await barrier;
        return snapshot;
      }
      return f.runner.run(request);
    });
    return Promise.allSettled(
      lanes.map((nonce, index) =>
        f.run(action, nonce, [], runner, clockOffsetsMs[index]),
      ),
    );
  }

  it("deterministically resolves simultaneous acquisitions and durably releases the loser", async () => {
    const f = await fixture();
    const outcomes = await concurrent(f, "acquire", [lane, otherLane]);
    expect(
      outcomes.filter((outcome) => outcome.status === "fulfilled"),
    ).toHaveLength(1);
    expect(
      outcomes.find((outcome) => outcome.status === "rejected"),
    ).toMatchObject({
      reason: { outcome: { code: "CONFLICT" } },
    });
    expect(f.comments).toHaveLength(3);
    expect(f.state().live).toHaveLength(1);
    expect(f.state().released).toHaveLength(1);
  });

  it("coalesces identical simultaneous replacements without extra comments", async () => {
    const f = await fixture();
    await f.run("acquire");
    f.advance(60);
    await f.run("renew");
    f.advance(60);
    const outcomes = await concurrent(
      f,
      "renew",
      [lane, lane],
      "api repos/owner/repo/issues/comments/2",
    );
    expect(outcomes).toMatchObject([
      { status: "fulfilled", value: { ok: true } },
      { status: "fulfilled", value: { ok: true } },
    ]);
    expect(f.comments).toHaveLength(2);
    expect(f.state().live).toMatchObject([{ renewalCount: 2 }]);
  });

  it("fails closed on conflicting simultaneous heartbeat replacements", async () => {
    const f = await fixture();
    await f.run("acquire");
    f.advance(60);
    await f.run("renew");
    f.advance(60);
    const outcomes = await concurrent(
      f,
      "renew",
      [lane, lane],
      "api repos/owner/repo/issues/comments/2",
      [0, 500],
    );
    expect(
      outcomes.filter((outcome) => outcome.status === "fulfilled"),
    ).toHaveLength(1);
    expect(
      outcomes.find((outcome) => outcome.status === "rejected"),
    ).toMatchObject({
      reason: { outcome: { code: "UNKNOWN" } },
    });
    expect(f.comments).toHaveLength(2);
    expect(f.state().live).toMatchObject([
      { renewalCount: 2, expiresAt: "2026-08-19T10:17:00.500Z" },
    ]);
  });

  it("keeps simultaneous releases terminal and subsequent release idempotent", async () => {
    const f = await fixture();
    await f.run("acquire");
    f.advance(60);
    const outcomes = await concurrent(f, "release", [lane, lane]);
    expect(outcomes).toMatchObject([
      { status: "fulfilled", value: { ok: true } },
      { status: "fulfilled", value: { ok: true } },
    ]);
    expect(f.state().live).toEqual([]);
    expect(f.state().lapsed).toEqual([]);
    expect(f.state().released).toHaveLength(1);
    const count = f.comments.length;
    await expect(f.run("release")).resolves.toMatchObject({
      data: { idempotent: true },
    });
    expect(f.comments).toHaveLength(count);
  });

  it("resolves identical simultaneous first renewals to the lowest heartbeat comment", async () => {
    const f = await fixture();
    await f.run("acquire");
    f.advance(60);
    const outcomes = await concurrent(f, "renew", [lane, lane]);
    expect(outcomes).toMatchObject([
      { status: "fulfilled", value: { ok: true } },
      { status: "fulfilled", value: { ok: true } },
    ]);
    expect(f.comments).toHaveLength(3);
    expect(f.state().live).toMatchObject([
      { laneNonce: lane, renewalCommentId: 2, renewalCount: 1 },
    ]);
    f.advance(60);
    await expect(f.run("renew")).resolves.toMatchObject({
      data: { claim: { renewalCommentId: 2, renewalCount: 2 } },
    });
    expect(f.comments).toHaveLength(3);
    await expect(f.run("status")).resolves.toMatchObject({
      data: { winner: { laneNonce: lane }, abandoned: false },
    });
    await expect(f.run("release")).resolves.toMatchObject({ ok: true });
    await expect(f.run("acquire", otherLane)).resolves.toMatchObject({
      ok: true,
    });
    expect(f.state().live).toMatchObject([{ laneNonce: otherLane }]);
  });

  it("reports the losing duplicate first renewal as unknown and keeps the issue usable", async () => {
    const f = await fixture();
    await f.run("acquire");
    f.advance(60);
    const outcomes = await concurrent(
      f,
      "renew",
      [lane, lane],
      commentListRequest,
      [0, 500],
    );
    expect(
      outcomes.filter((outcome) => outcome.status === "fulfilled"),
    ).toHaveLength(1);
    expect(
      outcomes.find((outcome) => outcome.status === "rejected"),
    ).toMatchObject({ reason: { outcome: { code: "UNKNOWN" } } });
    expect(f.comments).toHaveLength(3);
    expect(f.state().live).toMatchObject([
      { laneNonce: lane, renewalCommentId: 2, renewalCount: 1 },
    ]);
    await expect(f.run("release")).resolves.toMatchObject({ ok: true });
    await expect(f.run("acquire", otherLane)).resolves.toMatchObject({
      ok: true,
    });
    expect(f.state().live).toMatchObject([{ laneNonce: otherLane }]);
  });
});

describe("trusted evidence policy", () => {
  it.each(["missing", "different", "matching"] as const)(
    "records reviewer reading and refuses approval of %s build reading evidence",
    async (mode) => {
      const cwd = await workspace("review-required-reading");
      directories.push(cwd);
      const config = policyConfig({ readFirst: ["AGENTS.md"] });
      const fixture = shipRunner(config, "reviewer");
      const runner = new RoutingRunner((request) => {
        if (
          request.args?.at(-1) ===
          `repos/owner/repo/contents/AGENTS.md?ref=${baseSha}`
        ) {
          return result(
            JSON.stringify({
              type: "file",
              encoding: "base64",
              content: Buffer.from("Background rules").toString("base64"),
              sha: "f".repeat(40),
            }),
          );
        }
        return fixture.runner.run(request);
      });
      const adapter = new GitHubAdapter(runner, "owner/repo", cwd);
      const reading = await prepareRequiredReading({
        policy: {
          repository: "owner/repo",
          refName: "main",
          commitSha: baseSha,
          config,
          configDigest: configDigest(config),
        },
        issue: await adapter.getIssue(9),
        github: adapter,
        externalRunner: () => {
          throw new Error("No external source declared");
        },
        cwd,
        stageDirectory: cwd,
      });
      try {
        if (mode !== "missing") {
          const record = structuredClone(reading!.readingList);
          if (mode === "different") record.sources[0]!.commitSha = headSha;
          const { digest: oldDigest, ...unsigned } = fixture.verification;
          expect(oldDigest).toHaveLength(64);
          const withReading = { ...unsigned, readingList: record };
          const verification = VerificationEvidenceSchema.parse({
            ...withReading,
            digest: evidenceDigest(withReading),
          });
          const build = {
            ...fixture.build,
            evidenceDigest: verification.digest,
          };
          fixture.comments[0]!.body = encodeArtifact("build-record", build);
          fixture.comments[1]!.body = encodeArtifact(
            "verification",
            verification,
          );
          fixture.setPullRequestBody(encodeArtifact("build-record", build));
        }
        const environment = { AGENT_PIPELINE_STAGE_DIRECTORY: cwd };
        const scope = await executeCommand(["review", "scope", "--pr", "7"], {
          cwd,
          runner,
          environment,
        });
        expect(scope).toMatchObject({
          data: {
            verification: {
              readingList: reading!.readingList,
              readingVerdict:
                mode === "matching" ? "matched" : "request-changes",
            },
          },
        });
        const args = [
          "review",
          "post",
          "--pr",
          "7",
          "--sha",
          headSha,
          "--namespace",
          "source",
          "--verdict",
          "approve",
          "--summary",
          "Independent review",
        ];
        await expect(
          executeCommand([...args, "--dry-run"], { cwd, runner, environment }),
        ).rejects.toMatchObject({ outcome: { code: "BLOCKED" } });
        const acknowledged = [...args, "--reading-digest", reading!.digest];
        const dryRun = await executeCommand([...acknowledged, "--dry-run"], {
          cwd,
          runner,
          environment,
        });
        expect(dryRun).toMatchObject({
          data: {
            verdict: {
              verdict: mode === "matching" ? "approve" : "request-changes",
              readingList: reading!.readingList,
            },
          },
        });
        const posted = await executeCommand(acknowledged, {
          cwd,
          runner,
          environment,
        });
        expect(posted).toMatchObject({
          data: {
            verdict: {
              verdict: mode === "matching" ? "approve" : "request-changes",
              readingList: reading!.readingList,
            },
          },
        });
        if (mode !== "matching") {
          await expect(
            executeCommand(["ship", "check", "--pr", "7"], { cwd, runner }),
          ).rejects.toMatchObject({ outcome: { code: "BLOCKED" } });
        }
      } finally {
        await chmod(path.join(cwd, "reading"), 0o700);
      }
    },
  );

  it("onboarding proposes only existing regular rule files and config validate accepts the proposal", async () => {
    const cwd = await workspace("onboard-reading");
    directories.push(cwd);
    await mkdir(path.join(cwd, ".github"));
    await writeFile(path.join(cwd, "AGENTS.md"), "Existing rules");
    await writeFile(
      path.join(cwd, ".github", "copilot-instructions.md"),
      "Existing instructions",
    );
    const runner = new RoutingRunner((request) => {
      const args = request.args?.join(" ") ?? "";
      if (args === "rev-parse --show-toplevel") return result(cwd);
      if (args === "remote get-url origin")
        return result("https://github.com/owner/repo.git");
      if (args === "branch --show-current") return result("main");
      if (args.startsWith("status ")) return result();
      throw new Error(`Unexpected onboarding request ${args}`);
    });
    const proposed = await executeCommand(["onboard", "inspect"], {
      cwd,
      runner,
    });
    expect(proposed).toMatchObject({
      data: {
        proposedConfig: {
          readFirst: ["AGENTS.md", ".github/copilot-instructions.md"],
        },
      },
    });
    await writeFile(
      path.join(cwd, ".agent-pipeline.yml"),
      configToYaml(
        policyConfig({
          readFirst: ["AGENTS.md", ".github/copilot-instructions.md"],
          externalSpecifications: [
            {
              repository: "owner/spec",
              ref: "main",
              paths: ["docs/STATUS.md"],
            },
          ],
        }),
      ),
    );
    await expect(
      executeCommand(["config", "validate"], { cwd, runner }),
    ).resolves.toMatchObject({ ok: true, code: "OK" });
  });

  it("preserves changed files through credential-scoped verification and reports bounded failure tails", async () => {
    const root = await workspace("verification-failure-diagnostics");
    directories.push(root);
    const nodeRunner = new NodeProcessRunner();
    const config = policyConfig({
      commands: {
        failing: {
          run: ["failing-command", "--flag"],
          timeoutSeconds: 60,
          when: "always",
          paths: ["**"],
          required: true,
        },
      },
    });
    const laneNonce = "11111111-1111-4111-8111-111111111111";
    const tokenNonce = "22222222-2222-4222-8222-222222222222";
    const git = async (args: string[]) => {
      const response = await nodeRunner.run({
        command: "git",
        args,
        cwd: root,
      });
      if (response.exitCode !== 0) throw new Error(response.stderr);
      return response.stdout.trim();
    };
    await git(["init", "--quiet", "--initial-branch=main"]);
    await git(["config", "user.name", "Fixture"]);
    await git(["config", "user.email", "fixture@example.invalid"]);
    await git(["remote", "add", "origin", "https://github.com/owner/repo.git"]);
    await writeFile(
      path.join(root, ".agent-pipeline.yml"),
      configToYaml(config),
    );
    await git(["add", ".agent-pipeline.yml"]);
    await git(["commit", "--quiet", "--message", "trusted base"]);
    const base = await git(["rev-parse", "HEAD"]);
    await git(["switch", "--quiet", "--create", "feature"]);
    await mkdir(path.join(root, "src"));
    await writeFile(path.join(root, "src", "change.ts"), "export {};\n");
    await git(["add", "src/change.ts"]);
    await git(["commit", "--quiet", "--message", "change"]);
    const claim = ClaimRecordSchema.parse({
      version: 2,
      kind: "claim",
      action: "acquire",
      issue: 25,
      actor: "builder",
      laneNonce,
      tokenNonce,
      createdAt: "2026-09-10T16:00:00.000Z",
      expiresAt: "2026-09-10T16:15:00.000Z",
      policySha: base,
      configDigest: configDigest(config),
    });
    const stdout = `stdout-prefix${"o".repeat(2_048)}`;
    const stderr = `stderr-prefix${"e".repeat(2_048)}`;
    const runner = new RoutingRunner(async (request) => {
      if (request.command === "git") return await nodeRunner.run(request);
      if (request.command === "failing-command") {
        expect(request.env).toMatchObject({
          AGENT_PIPELINE_CHANGED_FILES: '["src/change.ts"]',
        });
        expect(request.env).not.toHaveProperty("GH_TOKEN");
        expect(request.env).not.toHaveProperty("PIPELINE_BUILDER_TOKEN");
        return result(stdout, 1, stderr);
      }
      const joined = (request.args ?? []).join(" ");
      if (joined === "api repos/owner/repo")
        return result(JSON.stringify({ default_branch: "main" }));
      if (joined === "api repos/owner/repo/commits/main")
        return result(JSON.stringify({ sha: base }));
      if (
        joined ===
        `api repos/owner/repo/contents/.agent-pipeline.yml?ref=${base}`
      ) {
        return result(
          JSON.stringify({
            type: "file",
            encoding: "base64",
            content: Buffer.from(configToYaml(config)).toString("base64"),
            sha: "e".repeat(40),
          }),
        );
      }
      if (joined === "api user")
        return result(JSON.stringify({ login: "builder", id: 25 }));
      if (joined === "api repos/owner/repo/issues/25") {
        return result(
          JSON.stringify({
            number: 25,
            title: "Verification failure",
            body: "",
            state: "open",
            user: { login: "operator" },
            labels: ["status:claimed"],
          }),
        );
      }
      if (
        joined ===
        "api --paginate --slurp repos/owner/repo/issues/25/comments?per_page=100"
      ) {
        return result(
          JSON.stringify([
            [
              {
                id: 1,
                body: encodeArtifact("claim", claim),
                created_at: claim.createdAt,
                user: { login: "builder" },
              },
            ],
          ]),
        );
      }
      throw new Error(`Unexpected request: ${request.command} ${joined}`);
    });
    const credential = resolveRoleCredential(
      "builder",
      UserConfigSchema.parse({
        schemaVersion: 1,
        orchestrator: "human",
        credentials: {
          builder: { actor: "builder", tokenEnv: "PIPELINE_BUILDER_TOKEN" },
        },
      }),
      {
        PATH: process.env.PATH,
        HOME: root,
        PIPELINE_BUILDER_TOKEN: "dummy-builder-credential",
      },
    );

    await expect(
      executeCommand(
        ["verify", "commands", "--issue", "25", "--lane-nonce", laneNonce],
        {
          cwd: root,
          runner: withRoleCredentials(runner, credential),
          clock: { now: () => new Date("2026-09-10T16:10:00.000Z") },
        },
      ),
    ).rejects.toMatchObject({
      outcome: {
        code: "COMMAND_FAILED",
        data: {
          argv: ["failing-command", "--flag"],
          exitCode: 1,
          timedOut: false,
          stdoutTail: "o".repeat(2_048),
          stderrTail: "e".repeat(2_048),
        },
      },
    });
  });

  it("does not let shared-login worker identity satisfy an independent human gate", async () => {
    const cwd = await workspace("shared-login-human-gate");
    directories.push(cwd);
    const config = policyConfig({
      authentication: { mode: "shared-login" },
      controlPlanePaths: ["src/**"],
    });
    config.roles.reviewers = ["builder"];
    config.github.humanApprovers = ["builder"];
    const fixture = shipRunner(config);
    const runner = new RoutingRunner(async (request) => {
      if (
        (request.args ?? []).some((arg) => arg.includes("/pulls/7/reviews"))
      ) {
        return result(
          JSON.stringify([
            [
              {
                id: 1,
                user: { login: "builder" },
                state: "APPROVED",
                commit_id: headSha,
                submitted_at: "2026-08-19T10:03:00.000Z",
              },
            ],
          ]),
        );
      }
      return await fixture.runner.run(request);
    });
    await expect(
      executeCommand(["ship", "check", "--pr", "7"], { cwd, runner }),
    ).rejects.toMatchObject({
      outcome: {
        code: "BLOCKED",
        data: { eligibleHumanApprovers: [] },
      },
    });
  });

  it("accepts separate shared-login worker evidence and rejects missing or reused review run attribution", async () => {
    const cwd = await workspace("shared-login-evidence");
    directories.push(cwd);
    const config = policyConfig({ authentication: { mode: "shared-login" } });
    config.roles.reviewers = ["builder"];
    const { runner, comments } = shipRunner(config, "builder");
    const review = [
      "review",
      "post",
      "--pr",
      "7",
      "--sha",
      headSha,
      "--namespace",
      "source",
      "--verdict",
      "approve",
      "--summary",
      "Independent context review",
      "--dry-run",
    ];
    await expect(executeCommand(review, { cwd, runner })).rejects.toMatchObject(
      { outcome: { code: "UNAUTHORIZED" } },
    );
    await expect(
      executeCommand(review, {
        cwd,
        runner,
        environment: {
          AGENT_PIPELINE_ROLE: "reviewer",
          AGENT_PIPELINE_WORKER_RUN_ID: "33333333-3333-4333-8333-333333333333",
        },
      }),
    ).rejects.toMatchObject({ outcome: { code: "UNAUTHORIZED" } });
    const outcome = await executeCommand(review, {
      cwd,
      runner,
      environment: {
        AGENT_PIPELINE_ROLE: "reviewer",
        AGENT_PIPELINE_WORKER_RUN_ID: "55555555-5555-4555-8555-555555555555",
      },
    });
    expect(outcome.ok).toBe(true);
    expect(
      (await executeCommand(["ship", "check", "--pr", "7"], { cwd, runner }))
        .ok,
    ).toBe(true);
    const forged = ReviewVerdictSchema.parse(
      JSON.parse(comments[2]!.body.split("\n")[1]!),
    );
    forged.worker!.runId = "33333333-3333-4333-8333-333333333333";
    comments[2]!.body = encodeArtifact("review-verdict", forged);
    await expect(
      executeCommand(["ship", "check", "--pr", "7"], { cwd, runner }),
    ).rejects.toMatchObject({ outcome: { code: "BLOCKED" } });
  });

  it.each([undefined, { mode: "strict" as const }])(
    "keeps scope and post actor exclusions consistent with authentication %j",
    async (authentication) => {
      const cwd = await workspace("strict-review-independence");
      directories.push(cwd);
      const config = policyConfig({ authentication });
      const { runner } = shipRunner(config, "reviewer", [
        "reviewer",
        "other-contributor",
        "builder",
        "reviewer",
      ]);
      const scope = await executeCommand(["review", "scope", "--pr", "7"], {
        cwd,
        runner,
      });
      expect(scope).toMatchObject({
        ok: true,
        code: "OK",
        data: {
          authenticationMode: "strict",
          actorIndependenceEnforced: true,
          disallowedReviewers: ["builder", "reviewer", "other-contributor"],
        },
      });
      const args = [
        "review",
        "post",
        "--pr",
        "7",
        "--sha",
        headSha,
        "--namespace",
        "source",
        "--verdict",
        "approve",
        "--summary",
        "Review by a contributing actor",
      ];
      for (const dryRun of [true, false]) {
        await expect(
          executeCommand([...args, ...(dryRun ? ["--dry-run"] : [])], {
            cwd,
            runner,
          }),
        ).rejects.toMatchObject({
          outcome: {
            code: "UNAUTHORIZED",
            message:
              "Reviewer participated in claim, build, evidence, PR authorship, or commits",
          },
        });
      }
      expect(
        runner.requests.some(
          (request) =>
            request.args?.includes("POST") || request.args?.includes("PATCH"),
        ),
      ).toBe(false);
    },
  );

  it.each(["strict", "shared-login"] as const)(
    "posts a permitted verdict consistently with scope in %s mode",
    async (mode) => {
      const cwd = await workspace(`${mode}-review-scope-post`);
      directories.push(cwd);
      const config = policyConfig({ authentication: { mode } });
      const actor = mode === "shared-login" ? "builder" : "reviewer";
      config.roles.reviewers = [actor];
      const { runner, comments } = shipRunner(config, actor, ["builder"]);
      const environment = {
        AGENT_PIPELINE_ROLE: "reviewer",
        AGENT_PIPELINE_WORKER_RUN_ID: "55555555-5555-4555-8555-555555555555",
      };
      const scope = await executeCommand(["review", "scope", "--pr", "7"], {
        cwd,
        runner,
        environment,
      });
      expect(scope).toMatchObject({
        ok: true,
        code: "OK",
        data: {
          authenticationMode: mode,
          actorIndependenceEnforced: mode === "strict",
          disallowedReviewers: mode === "strict" ? ["builder"] : [],
        },
      });
      const args = [
        "review",
        "post",
        "--pr",
        "7",
        "--sha",
        headSha,
        "--namespace",
        "source",
        "--verdict",
        "approve",
        "--summary",
        "Review in an independent worker context",
      ];
      const dryRun = await executeCommand([...args, "--dry-run"], {
        cwd,
        runner,
        environment,
      });
      expect(dryRun).toMatchObject({
        ok: true,
        code: "OK",
        data: { planned: true, completed: false, verdict: { actor } },
      });
      expect(comments).toHaveLength(3);
      const posted = await executeCommand(args, { cwd, runner, environment });
      expect(posted).toMatchObject({
        ok: true,
        code: "OK",
        data: { verdict: { actor, verdict: "approve" } },
      });
      expect(comments).toHaveLength(4);
      expect(comments.at(-1)).toMatchObject({ user: { login: actor } });
      expect(comments.at(-1)!.body).toContain(
        '"summary":"Review in an independent worker context"',
      );
    },
  );

  it("upserts shared-login verdicts by role, run, and namespace without replacing another run", async () => {
    const cwd = await workspace("shared-login-upsert");
    directories.push(cwd);
    const config = policyConfig({ authentication: { mode: "shared-login" } });
    config.roles.reviewers = ["builder"];
    const { runner, comments } = shipRunner(config, "builder");
    const environment = {
      AGENT_PIPELINE_ROLE: "reviewer",
      AGENT_PIPELINE_WORKER_RUN_ID: "55555555-5555-4555-8555-555555555555",
    };
    const args = [
      "review",
      "post",
      "--pr",
      "7",
      "--sha",
      headSha,
      "--namespace",
      "source",
      "--verdict",
      "approve",
      "--summary",
    ];
    await executeCommand([...args, "First verdict"], {
      cwd,
      runner,
      environment,
    });
    await executeCommand([...args, "Updated verdict"], {
      cwd,
      runner,
      environment,
    });
    expect(
      comments.filter((comment) =>
        comment.body.includes(environment.AGENT_PIPELINE_WORKER_RUN_ID),
      ),
    ).toHaveLength(1);
    expect(comments.at(-1)!.body).toContain("Updated verdict");
    expect(comments[2]!.body).toContain("44444444-4444-4444-8444-444444444444");
  });

  it("keeps a worker's review decision immutable so it cannot erase a repair round", async () => {
    const cwd = await workspace("immutable-review-decision");
    directories.push(cwd);
    const config = policyConfig({ authentication: { mode: "shared-login" } });
    config.roles.reviewers = ["builder"];
    const { runner, comments } = shipRunner(config, "builder");
    const environment = {
      AGENT_PIPELINE_ROLE: "reviewer",
      AGENT_PIPELINE_WORKER_RUN_ID: "55555555-5555-4555-8555-555555555555",
    };
    const args = [
      "review",
      "post",
      "--pr",
      "7",
      "--sha",
      headSha,
      "--namespace",
      "source",
      "--summary",
      "Finding",
    ];
    await executeCommand([...args, "--verdict", "request-changes"], {
      cwd,
      runner,
      environment,
    });
    const before = comments.map((comment) => comment.body);
    await expect(
      executeCommand([...args, "--verdict", "approve"], {
        cwd,
        runner,
        environment,
      }),
    ).rejects.toMatchObject({ outcome: { code: "CONFLICT" } });
    expect(comments.map((comment) => comment.body)).toEqual(before);
  });

  it.each([
    { label: "status:ready-for-human" },
    { label: "status:parked" },
    { label: "status:blocked" },
    { label: "status:decision" },
    { state: "closed" },
  ])(
    "blocks PR routing and merging for an inactive linked issue: %j",
    async (issue) => {
      const cwd = await workspace("paused-pr");
      directories.push(cwd);
      const { runner } = shipRunner(
        policyConfig({
          lifecycle: {
            statusAliases: { blocked: "parked", decision: "ready-for-human" },
          },
        }),
        "shipper",
        [],
        undefined,
        undefined,
        issue,
      );
      const route = await executeCommand(
        ["operate", "next-state", "--pr", "7"],
        { cwd, runner },
      );
      expect(route).toMatchObject({
        ok: true,
        data: {
          next: null,
          stop:
            issue.state === "closed" ? "issue is closed" : "waiting on a human",
        },
      });
      await expect(
        executeCommand(["ship", "enqueue", "--pr", "7"], { cwd, runner }),
      ).rejects.toMatchObject({ outcome: { code: "BLOCKED" } });
      expect(
        runner.requests.some(
          (request) =>
            request.args?.[0] === "pr" && request.args[1] === "merge",
        ),
      ).toBe(false);
    },
  );

  it("requires exact required command names, argv, policy digest, and no extras", () => {
    const config = policyConfig();
    const policy = {
      repository: "owner/repo",
      refName: "main",
      commitSha: baseSha,
      config,
      configDigest: configDigest(config),
    };
    const valid = evidence(config);
    expect(requiredCommands(config, ["src/index.ts"])).toEqual([
      { name: "test", argv: ["node", "--test"], timeoutSeconds: 60 },
    ]);
    expect(() =>
      verifyEvidencePolicy(valid, policy, headSha, 9, ["src/index.ts"]),
    ).not.toThrow();
    expect(() =>
      verifyEvidencePolicy(
        {
          ...valid,
          commands: [
            ...valid.commands,
            { ...valid.commands[0]!, name: "extra" },
          ],
        },
        policy,
        headSha,
        9,
        ["src/index.ts"],
      ),
    ).toThrow(/missing or extra/);
    expect(() =>
      verifyEvidencePolicy(
        {
          ...valid,
          commands: [{ ...valid.commands[0]!, argv: ["npm", "test"] }],
        },
        policy,
        headSha,
        9,
        ["src/index.ts"],
      ),
    ).toThrow(/trusted policy/);
  });

  it("rejects duplicate commands and recomputes the digest", () => {
    const config = policyConfig();
    const valid = evidence(config);
    const duplicateWithoutDigest = {
      version: valid.version,
      kind: valid.kind,
      sha: valid.sha,
      issue: valid.issue,
      actor: valid.actor,
      role: valid.role,
      policySha: valid.policySha,
      configDigest: valid.configDigest,
      commands: [valid.commands[0]!, valid.commands[0]!],
      createdAt: valid.createdAt,
    };
    expect(() =>
      parseEvidence({
        ...duplicateWithoutDigest,
        digest: evidenceDigest(duplicateWithoutDigest),
      }),
    ).toThrow(/duplicate/);
    expect(() => parseEvidence({ ...valid, digest: "0".repeat(64) })).toThrow(
      /digest/,
    );
  });
});

describe("release-blocking command integrity", () => {
  it("supports plugin status and operate entry points without local policy", async () => {
    const root = await workspace("front-door");
    directories.push(root);
    const config = policyConfig();
    const { runner: prRunner } = shipRunner(config);
    const runner = new RoutingRunner((request) => {
      const policy = policyRoute(request, config);
      if (policy !== undefined) return policy;
      const joined = (request.args ?? []).join(" ");
      if (
        joined ===
        "api --paginate --slurp repos/owner/repo/issues?state=open&per_page=100"
      ) {
        return result(
          JSON.stringify([
            [
              {
                number: 3,
                title: "Issue",
                body: "",
                state: "open",
                user: { login: "reporter" },
                labels: [{ name: "status:ready-for-agent" }],
              },
              {
                number: 7,
                title: "PR",
                body: "",
                state: "open",
                user: { login: "builder" },
                labels: [],
                pull_request: {},
              },
            ],
          ]),
        );
      }
      if (joined === "api repos/owner/repo/issues/3") {
        return result(
          JSON.stringify({
            number: 3,
            title: "Issue",
            body: "",
            state: "open",
            user: { login: "operator" },
            labels: ["status:ready-for-agent"],
          }),
        );
      }
      if (joined.includes("/pulls?")) return result("[[]]");
      if (joined.includes("repos/owner/repo/issues/3/comments?"))
        return result("[[]]");
      if (joined === "api repos/owner/repo/issues/7") {
        return result(JSON.stringify({ ...prJson(""), pull_request: {} }));
      }
      return prRunner.run(request);
    });

    const status = await executeCommand(["status"], { cwd: root, runner });
    expect(status).toMatchObject({
      data: {
        lanes: [
          { kind: "issue", number: 3, state: "ready-for-agent" },
          { kind: "pull-request", number: 7, next: "review" },
        ],
      },
    });
    const operate = await executeCommand(["operate"], { cwd: root, runner });
    expect(operate).toMatchObject({
      data: {
        lanes: [
          { target: { kind: "issue", number: 3 }, next: "builder", stop: null },
          {
            target: { kind: "pull-request", number: 7 },
            next: null,
            stop: "merge is queued",
          },
        ],
      },
    });
  });

  it("completes epic proposal, human approval, and independent structural validation", async () => {
    const root = await workspace("epic-flow");
    directories.push(root);
    const config = policyConfig();
    await writeFile(
      path.join(root, "plan.json"),
      JSON.stringify({
        version: 1,
        epic: 12,
        tasks: [
          {
            id: "implementation",
            title: "Implement",
            owner: "builder",
            dependsOn: [],
            acceptanceCriteria: ["passes"],
            commands: ["test"],
          },
        ],
      }),
    );
    let currentActor = "planner";
    let labels = ["status:ready-for-human"];
    const comments: Array<{
      id: number;
      body: string;
      created_at: string;
      user: { login: string };
    }> = [];
    const runner = new RoutingRunner((request) => {
      const policy = policyRoute(request, config);
      if (policy !== undefined) return policy;
      const args = request.args ?? [];
      const joined = args.join(" ");
      if (joined === "api user") {
        return result(JSON.stringify({ login: currentActor }));
      }
      if (joined === "api repos/owner/repo/issues/12") {
        return result(
          JSON.stringify({
            number: 12,
            title: "Epic",
            body: "",
            state: "open",
            user: { login: "human" },
            labels,
          }),
        );
      }
      if (args.includes("PUT") && joined.includes("/issues/12/labels")) {
        labels = (JSON.parse(request.input ?? "{}") as { labels: string[] })
          .labels;
        return result(JSON.stringify(labels));
      }
      if (
        joined ===
        "api --paginate --slurp repos/owner/repo/issues/12/comments?per_page=100"
      ) {
        return result(JSON.stringify([[...comments]]));
      }
      if (
        args.includes("--method") &&
        args.includes("POST") &&
        joined.includes("/issues/12/comments")
      ) {
        const body = (JSON.parse(request.input ?? "{}") as { body: string })
          .body;
        const comment = {
          id: comments.length + 1,
          body,
          created_at: `2026-08-19T10:0${comments.length}:00.000Z`,
          user: { login: currentActor },
        };
        comments.push(comment);
        return result(JSON.stringify(comment));
      }
      const commentMatch = /issues\/comments\/(\d+)/.exec(joined);
      if (commentMatch !== null) {
        return result(
          JSON.stringify(
            comments.find((comment) => comment.id === Number(commentMatch[1])),
          ),
        );
      }
      throw new Error(`Unexpected request: ${request.command} ${joined}`);
    });
    const proposed = await executeCommand(
      [
        "plan-epic",
        "propose",
        "--issue",
        "12",
        "--plan-json",
        JSON.stringify({
          version: 1,
          epic: 12,
          tasks: [
            {
              id: "implementation",
              title: "Implement",
              owner: "builder",
              dependsOn: [],
              acceptanceCriteria: ["passes"],
              commands: ["test"],
            },
          ],
        }),
      ],
      {
        cwd: root,
        runner,
        clock: { now: () => new Date("2026-08-19T10:00:00.000Z") },
      },
    );
    const proposedData = proposed.data as {
      artifact: { planDigest: string };
    };
    const legacyFile = await executeCommand(
      [
        "plan-epic",
        "propose",
        "--issue",
        "12",
        "--file",
        "plan.json",
        "--dry-run",
      ],
      { cwd: root, runner },
    );
    expect(legacyFile).toMatchObject({
      ok: true,
      data: { artifact: { planDigest: proposedData.artifact.planDigest } },
    });
    currentActor = "human";
    await executeCommand(
      [
        "plan-epic",
        "approve",
        "--issue",
        "12",
        "--digest",
        proposedData.artifact.planDigest,
      ],
      {
        cwd: root,
        runner,
        clock: { now: () => new Date("2026-08-19T10:01:00.000Z") },
      },
    );
    currentActor = "plan-checker";
    const checked = await executeCommand(
      ["plan-epic", "check", "--issue", "12"],
      {
        cwd: root,
        runner,
        clock: { now: () => new Date("2026-08-19T10:02:00.000Z") },
      },
    );
    expect(checked).toMatchObject({
      data: {
        artifact: {
          checker: "plan-checker",
          planDigest: proposedData.artifact.planDigest,
          verdict: "valid",
        },
      },
    });
    expect(comments).toHaveLength(3);
  });

  it("rejects ambiguous or invalid inline plans before any GitHub or Git operation", async () => {
    const runner = new RoutingRunner(() => {
      throw new Error("No process should run");
    });
    for (const options of [
      [],
      ["--file", "plan.json", "--plan-json", "{}"],
      ["--plan-json", "not json"],
      ["--plan-json", JSON.stringify({ version: 1, epic: 12, tasks: [] })],
      ["--plan-json", " ".repeat(49 * 1024)],
    ]) {
      await expect(
        executeCommand(["plan-epic", "propose", "--issue", "12", ...options], {
          cwd: process.cwd(),
          runner,
        }),
      ).rejects.toBeInstanceOf(Error);
    }
    expect(runner.requests).toHaveLength(0);
  });

  it("cleans up a losing lane-token race using injected clock time", async () => {
    const root = await workspace("claim-race");
    directories.push(root);
    const config = policyConfig({
      roles: {
        ...policyConfig().roles,
        builders: ["builder", "builder-2"],
      },
    });
    const policyDigest = configDigest(config);
    const competitor = ClaimRecordSchema.parse({
      version: 2,
      kind: "claim",
      action: "acquire",
      issue: 9,
      actor: "builder-2",
      laneNonce: "22222222-2222-4222-8222-222222222222",
      tokenNonce: "33333333-3333-4333-8333-333333333333",
      createdAt: "2026-08-19T09:59:59.000Z",
      expiresAt: "2026-08-19T10:14:59.000Z",
      policySha: baseSha,
      configDigest: policyDigest,
    });
    const posts: Array<{
      id: number;
      body: string;
      created_at: string;
      user: { login: string };
    }> = [];
    let commentLists = 0;
    const runner = new RoutingRunner((request) => {
      const policy = policyRoute(request, config);
      if (policy !== undefined) return policy;
      const args = request.args ?? [];
      const joined = args.join(" ");
      if (joined === "api repos/owner/repo/issues/9") {
        return result(
          JSON.stringify({
            number: 9,
            title: "Issue",
            body: "",
            state: "open",
            user: { login: "reporter" },
            labels: [{ name: "status:ready-for-agent" }],
          }),
        );
      }
      if (joined === "api user") {
        return result(JSON.stringify({ login: "builder" }));
      }
      if (
        joined ===
        "api --paginate --slurp repos/owner/repo/issues/9/comments?per_page=100"
      ) {
        commentLists += 1;
        if (commentLists === 1) return result(JSON.stringify([[]]));
        const base = [
          {
            id: 1,
            body: encodeArtifact("claim", competitor),
            created_at: competitor.createdAt,
            user: { login: "builder-2" },
          },
          posts[0],
        ];
        return result(
          JSON.stringify([commentLists === 2 ? base : [...base, posts[1]]]),
        );
      }
      if (
        args.includes("--method") &&
        args.includes("POST") &&
        joined.includes("/issues/9/comments")
      ) {
        const body = (JSON.parse(request.input ?? "{}") as { body: string })
          .body;
        const created = {
          id: 10 + posts.length,
          body,
          created_at: "2026-08-19T10:00:00.000Z",
          user: { login: "builder" },
        };
        posts.push(created);
        return result(JSON.stringify(created));
      }
      const commentMatch = /issues\/comments\/(\d+)/.exec(joined);
      if (commentMatch !== null) {
        return result(
          JSON.stringify(
            posts.find((comment) => comment.id === Number(commentMatch[1])),
          ),
        );
      }
      throw new Error(`Unexpected request: ${request.command} ${joined}`);
    });
    await expect(
      executeCommand(
        [
          "claim",
          "acquire",
          "--issue",
          "9",
          "--lane-nonce",
          "11111111-1111-4111-8111-111111111111",
        ],
        {
          cwd: root,
          runner,
          clock: { now: () => new Date("2026-08-19T10:00:00.000Z") },
        },
      ),
    ).rejects.toMatchObject({ outcome: { code: "CONFLICT" } });
    expect(posts).toHaveLength(2);
    expect(posts[1]?.body).toContain('"action":"release"');
    expect(
      runner.requests.some((request) =>
        request.args?.some((argument) => argument.includes("/labels")),
      ),
    ).toBe(false);
  });

  it("never lets a range verdict satisfy a pull request gate", async () => {
    const root = await workspace("ship-range-verdict");
    directories.push(root);
    const config = policyConfig();
    const { runner, comments } = shipRunner(config);
    expect(
      (
        await executeCommand(["ship", "check", "--pr", "7"], {
          cwd: root,
          runner,
        })
      ).ok,
    ).toBe(true);
    const verdict = ReviewVerdictSchema.parse(
      decodeArtifact(comments[2]!.body, "review-verdict"),
    );
    comments[2]!.body = encodeArtifact(
      "range-verdict",
      RangeVerdictSchema.parse({
        version: 1,
        kind: "range-verdict",
        issue: 9,
        range: {
          branch: "feature",
          baseSha,
          headSha,
          contentDigest: "9".repeat(64),
        },
        actor: verdict.actor,
        role: "reviewer",
        policySha: verdict.policySha,
        configDigest: verdict.configDigest,
        namespace: verdict.namespace,
        verdict: "approve",
        summary: verdict.summary,
        createdAt: verdict.createdAt,
      }),
    );
    await expect(
      executeCommand(["ship", "check", "--pr", "7"], { cwd: root, runner }),
    ).rejects.toMatchObject({ outcome: { code: "BLOCKED" } });
  });

  it("uses match-head immediately after a live head reread and verifies queue state", async () => {
    const root = await workspace("ship-toctou");
    directories.push(root);
    const config = policyConfig();
    const { runner } = shipRunner(config);
    const outcome = await executeCommand(["ship", "enqueue", "--pr", "7"], {
      cwd: root,
      runner,
    });
    expect(outcome).toMatchObject({
      ok: true,
      data: { sha: headSha, queue: { queued: true, position: 1 } },
    });
    const mergeIndex = runner.requests.findIndex(
      (request) => request.args?.[0] === "pr" && request.args[1] === "merge",
    );
    expect(mergeIndex).toBeGreaterThan(0);
    expect(runner.requests[mergeIndex]?.args).toContain("--match-head-commit");
    expect(runner.requests[mergeIndex]?.args).toContain(headSha);
    expect(runner.requests[mergeIndex - 1]?.args?.join(" ")).toBe(
      "api repos/owner/repo/pulls/7 --include",
    );
    expect(outcome.data).not.toHaveProperty("retirement");
    expect(
      runner.requests.some(
        (request) =>
          request.args?.join(" ") ===
          "rev-parse --path-format=absolute --git-common-dir",
      ),
    ).toBe(false);
  });

  it("retires a lane when shipping confirms a fresh merge", async () => {
    const root = await workspace("ship-fresh-lane-retirement");
    directories.push(root);
    const config = policyConfig();
    const fixture = shipRunner(config);
    const lane = await managedLane(root);
    let merged = false;
    const runner = shipRunnerWithLane(root, fixture.runner, lane, () =>
      prJson(encodeArtifact("build-record", fixture.build), null, merged),
    );
    const route = runner.run.bind(runner);
    runner.run = async (request) => {
      if (request.args?.[0] === "pr" && request.args[1] === "merge")
        merged = true;
      return await route(request);
    };

    const outcome = await executeCommand(["ship", "enqueue", "--pr", "7"], {
      cwd: root,
      runner,
    });

    expect(outcome).toMatchObject({
      ok: true,
      data: {
        merged: true,
        retirement: { state: "retired", issue: 9, branch: lane.branch },
      },
    });
    expect(
      runner.requests.some(
        (request) =>
          request.args?.join(" ") === `worktree remove -- ${lane.worktree}`,
      ),
    ).toBe(true);
  });

  it("retires a lane after finding its pull request already merged", async () => {
    const root = await workspace("ship-existing-lane-retirement");
    directories.push(root);
    const config = policyConfig();
    const fixture = shipRunner(config);
    const lane = await managedLane(root);
    const runner = shipRunnerWithLane(root, fixture.runner, lane, () =>
      prJson(encodeArtifact("build-record", fixture.build), null, true),
    );

    const outcome = await executeCommand(["ship", "enqueue", "--pr", "7"], {
      cwd: root,
      runner,
    });

    expect(outcome).toMatchObject({
      ok: true,
      data: {
        merged: true,
        idempotent: true,
        retirement: { state: "retired", issue: 9, branch: lane.branch },
      },
    });
  });

  it("reports a refused retirement without failing the confirmed merge", async () => {
    const root = await workspace("ship-refused-lane-retirement");
    directories.push(root);
    const config = policyConfig();
    const fixture = shipRunner(config);
    const lane = await managedLane(root);
    const runner = shipRunnerWithLane(
      root,
      fixture.runner,
      lane,
      () => prJson(encodeArtifact("build-record", fixture.build), null, true),
      true,
    );

    const outcome = await executeCommand(["ship", "enqueue", "--pr", "7"], {
      cwd: root,
      runner,
    });

    expect(outcome).toMatchObject({
      ok: true,
      data: {
        merged: true,
        retirement: {
          state: "refused",
          reason: "Managed lane worktree has uncommitted or untracked changes",
        },
      },
    });
  });

  it("prevents builders and commit participants from reviewing", async () => {
    const root = await workspace("self-review");
    directories.push(root);
    const config = policyConfig();
    const { runner } = shipRunner(config, "reviewer", ["reviewer"]);
    await expect(
      executeCommand(
        [
          "review",
          "post",
          "--pr",
          "7",
          "--sha",
          headSha,
          "--namespace",
          "source",
          "--verdict",
          "approve",
          "--summary",
          "self approval",
        ],
        { cwd: root, runner },
      ),
    ).rejects.toMatchObject({ outcome: { code: "UNAUTHORIZED" } });
    expect(
      runner.requests.some((request) => request.args?.includes("--method")),
    ).toBe(false);
  });

  it("dry-run performs trusted reads and clearly reports a planned mutation", async () => {
    const root = await workspace("dry-run");
    directories.push(root);
    const config = policyConfig();
    const { runner } = shipRunner(config);
    const outcome = await executeCommand(
      ["ship", "enqueue", "--pr", "7", "--dry-run"],
      { cwd: root, runner },
    );
    expect(outcome).toMatchObject({
      ok: true,
      data: { planned: true, completed: false },
    });
    expect(
      runner.requests.some(
        (request) => request.args?.[0] === "pr" && request.args[1] === "merge",
      ),
    ).toBe(false);
    expect(
      runner.requests.filter(
        (request) =>
          request.args?.join(" ") === "api repos/owner/repo/pulls/7 --include",
      ),
    ).toHaveLength(3);
  });

  it("classifies only configured gating checks for CI healing", async () => {
    const root = await workspace("ci-gates");
    directories.push(root);
    const config = policyConfig({
      ciHealing: {
        flakyChecks: ["test"],
        optionalGatingChecks: [],
        maxReruns: 1,
      },
    });
    const { runner } = shipRunner(
      config,
      "ci-healer",
      [],
      [
        {
          id: 1,
          name: "test",
          status: "completed",
          conclusion: "failure",
          details_url: "https://github.com/owner/repo/actions/runs/55/job/1",
        },
        {
          id: 2,
          name: "unconfigured-lint",
          status: "completed",
          conclusion: "failure",
        },
      ],
    );
    const outcome = await executeCommand(["heal-ci", "inspect", "--pr", "7"], {
      cwd: root,
      runner,
    });
    expect(outcome).toMatchObject({
      ok: true,
      data: {
        classification: "rerunnable",
        rerunnable: [{ name: "test", runId: 55 }],
      },
    });
    expect(JSON.stringify(outcome)).not.toContain("unconfigured-lint");
  });

  it("persists CI retry budget in trusted GitHub artifacts and reads back the run", async () => {
    const root = await workspace("ci-authority");
    directories.push(root);
    const config = policyConfig({
      ciHealing: {
        flakyChecks: ["test"],
        optionalGatingChecks: [],
        maxReruns: 1,
      },
    });

    const { runner } = shipRunner(
      config,
      "ci-healer",
      [],
      [
        {
          id: 1,
          name: "test",
          status: "completed",
          conclusion: "failure",
          details_url: "https://github.com/owner/repo/actions/runs/55/job/1",
        },
      ],
    );
    const outcome = await executeCommand(
      ["heal-ci", "rerun", "--pr", "7", "--run-id", "55"],
      {
        cwd: root,
        runner,
        clock: { now: () => new Date("2026-08-19T10:02:00.000Z") },
      },
    );
    expect(outcome).toMatchObject({
      ok: true,
      data: {
        marker: { action: "completed", attempt: 1 },
        run: { id: 55, headSha, status: "queued" },
      },
    });
    await expect(
      executeCommand(["heal-ci", "rerun", "--pr", "7", "--run-id", "55"], {
        cwd: root,
        runner,
        clock: { now: () => new Date("2026-08-19T10:03:00.000Z") },
      }),
    ).rejects.toMatchObject({ outcome: { code: "BLOCKED" } });
    expect(
      runner.requests.some((request) =>
        request.args?.some((argument) => argument.includes("ledger")),
      ),
    ).toBe(false);
  });

  it("recovers an interrupted CI completion record without spending another execution attempt", async () => {
    const root = await workspace("ci-resume");
    directories.push(root);
    const config = policyConfig({
      ciHealing: {
        flakyChecks: ["test"],
        optionalGatingChecks: [],
        maxReruns: 1,
      },
    });
    const fixture = shipRunner(
      config,
      "ci-healer",
      [],
      [
        {
          id: 1,
          name: "test",
          status: "completed",
          conclusion: "failure",
          details_url: "https://github.com/owner/repo/actions/runs/55/job/1",
        },
      ],
    );
    const args = ["heal-ci", "rerun", "--pr", "7", "--run-id", "55"];
    await executeCommand(args, { cwd: root, runner: fixture.runner });
    const completed = fixture.comments.findIndex((comment) =>
      comment.body.includes('"action":"completed"'),
    );
    expect(completed).toBeGreaterThan(-1);
    fixture.comments.splice(completed, 1);
    fixture.setWorkflowAttempt(1);
    await expect(
      executeCommand(args, { cwd: root, runner: fixture.runner }),
    ).rejects.toMatchObject({ outcome: { code: "UNKNOWN" } });
    fixture.setWorkflowAttempt(2);
    const recovered = await executeCommand(args, {
      cwd: root,
      runner: fixture.runner,
    });
    expect(recovered).toMatchObject({
      ok: true,
      data: {
        marker: { action: "completed", attempt: 1 },
        run: { attempt: 2 },
      },
    });
    expect(
      fixture.runner.requests.filter(
        (request) => request.args?.[0] === "run" && request.args[1] === "rerun",
      ),
    ).toHaveLength(1);
    await expect(
      executeCommand(args, { cwd: root, runner: fixture.runner }),
    ).rejects.toMatchObject({ outcome: { code: "BLOCKED" } });
  });

  it("rejects deployment and release authorization before merge", async () => {
    const root = await workspace("deploy-release");
    directories.push(root);
    const config = policyConfig({
      deployment: {
        evidenceChecks: [],
        healthChecks: ["smoke"],
        environment: "production",
        trustedActors: ["deployment-app"],
      },
    });
    const deploy = shipRunner(config, "deployer");
    await expect(
      executeCommand(["deploy", "record", "--pr", "7"], {
        cwd: root,
        runner: deploy.runner,
      }),
    ).rejects.toMatchObject({ outcome: { code: "BLOCKED" } });

    const release = shipRunner(config, "human");
    await expect(
      executeCommand(["release", "authorize", "--pr", "7"], {
        cwd: root,
        runner: release.runner,
      }),
    ).rejects.toMatchObject({ outcome: { code: "BLOCKED" } });
  });

  const narrativeBody =
    "This changes the retry backoff calculation so a transient GitHub error " +
    "does not exhaust the healer's rerun budget on the first attempt. It also " +
    "documents the new behavior in the operator guide and adds a regression " +
    "test for the boundary at the configured maximum.\n\n## Deviations\n\nNone.\n";

  it.each(["full", "trivial"] as const)(
    "adds governance after tier reduction for pull requests on the %s tier",
    async (tier) => {
      const root = await workspace(`governance-pr-${tier}`);
      directories.push(root);
      const config = policyConfig({
        reviews: {
          governedRoots: [".agent-pipeline.yml", "src/**"],
          namespaces: [
            { name: "source", paths: ["src/**"], required: true },
            { name: "audit", paths: ["src/**"], required: true },
          ],
        },
        trivialTier: {
          enabled: tier === "trivial",
          namespace: "source",
          maxFiles: 3,
          maxLines: 40,
          neverTrivial: [],
        },
      });
      const { runner } = shipRunner(config, "reviewer");
      const requiredNamespaces =
        tier === "trivial"
          ? ["source", "governance"]
          : ["source", "audit", "governance"];
      for (const namespace of ["source", "governance"]) {
        expect(
          await executeCommand(
            ["review", "scope", "--pr", "7", "--namespace", namespace],
            { cwd: root, runner },
          ),
        ).toMatchObject({
          ok: true,
          data: {
            shape: "pull-request",
            tier,
            namespaces: [namespace],
            requiredNamespaces,
            rubric: await reviewRubric(tier, undefined, namespace),
          },
        });
      }
    },
  );

  it.each(["full", "trivial"] as const)(
    "preserves pull-request requirements without a governed match on the %s tier",
    async (tier) => {
      const root = await workspace(`ungoverned-pr-${tier}`);
      directories.push(root);
      for (const governedRoots of [
        undefined,
        [".agent-pipeline.yml", "docs/**"],
      ]) {
        const config = policyConfig({
          reviews: {
            namespaces: [
              { name: "source", paths: ["src/**"], required: true },
              { name: "audit", paths: ["src/**"], required: true },
            ],
            ...(governedRoots === undefined ? {} : { governedRoots }),
          },
          trivialTier: {
            enabled: tier === "trivial",
            namespace: "source",
            maxFiles: 3,
            maxLines: 40,
            neverTrivial: [],
          },
        });
        const { runner } = shipRunner(config, "reviewer");
        const outcome = await executeCommand(["review", "scope", "--pr", "7"], {
          cwd: root,
          runner,
        });
        expect(outcome).toMatchObject({
          data: {
            tier,
            namespaces: tier === "trivial" ? ["source"] : ["source", "audit"],
            requiredNamespaces:
              tier === "trivial" ? ["source"] : ["source", "audit"],
            rubric: await reviewRubric(tier),
          },
        });
      }
    },
  );

  it.each([false, true])(
    "uses base policy when the pull-request diff changes governed roots (base enabled: %s)",
    async (baseEnabled) => {
      const root = await workspace("governance-pr-base-policy");
      directories.push(root);
      const reviews = {
        namespaces: [{ name: "source", paths: ["**"], required: true }],
      };
      const config = policyConfig({
        reviews: {
          ...reviews,
          ...(baseEnabled ? { governedRoots: [".agent-pipeline.yml"] } : {}),
        },
      });
      await writeFile(
        path.join(root, ".agent-pipeline.yml"),
        configToYaml({
          ...config,
          reviews: {
            ...reviews,
            ...(baseEnabled ? {} : { governedRoots: [".agent-pipeline.yml"] }),
          },
        }),
      );
      const { runner } = shipRunner(
        config,
        "reviewer",
        [],
        undefined,
        undefined,
        {},
        [".agent-pipeline.yml", "src/index.ts"],
      );
      expect(
        await executeCommand(["review", "scope", "--pr", "7"], {
          cwd: root,
          runner,
        }),
      ).toMatchObject({
        data: {
          files: [".agent-pipeline.yml", "src/index.ts"],
          requiredNamespaces: baseEnabled
            ? ["source", "governance"]
            : ["source"],
        },
      });
      expect(
        runner.requests.some((request) =>
          request.args?.some((arg) =>
            arg.includes(`contents/.agent-pipeline.yml?ref=${headSha}`),
          ),
        ),
      ).toBe(false);
    },
  );

  it("does not let computed governance replace existing required path coverage", async () => {
    const root = await workspace("governance-pr-uncovered");
    directories.push(root);
    const config = policyConfig({
      reviews: {
        namespaces: [{ name: "source", paths: ["docs/**"], required: true }],
        governedRoots: ["**"],
      },
    });
    const { runner } = shipRunner(config, "reviewer");
    await expect(
      executeCommand(["review", "scope", "--pr", "7"], { cwd: root, runner }),
    ).rejects.toMatchObject({
      outcome: {
        code: "BLOCKED",
        message: "No trusted review namespace covers the immutable diff",
      },
    });
  });

  it("does not make an otherwise inapplicable trivial-tier namespace applicable", async () => {
    const root = await workspace("governance-tier-applicability");
    directories.push(root);
    const config = policyConfig({
      reviews: {
        namespaces: [
          { name: "source", paths: ["src/**"], required: true },
          { name: "governance", paths: ["docs/**"], required: true },
        ],
        governedRoots: [".agent-pipeline.yml", "src/**"],
      },
      trivialTier: {
        enabled: true,
        namespace: "governance",
        maxFiles: 3,
        maxLines: 40,
        neverTrivial: [],
      },
    });
    const { runner } = shipRunner(config, "reviewer");
    expect(
      await executeCommand(["review", "scope", "--pr", "7"], {
        cwd: root,
        runner,
      }),
    ).toMatchObject({
      data: { tier: "full", requiredNamespaces: ["source", "governance"] },
    });
  });

  it.each([false, true])(
    "requires computed governance exactly once when it is already declared (required: %s)",
    async (required) => {
      const root = await workspace("governance-namespace-deduplication");
      directories.push(root);
      const config = policyConfig({
        reviews: {
          namespaces: [
            { name: "source", paths: ["src/**"], required: true },
            { name: "governance", paths: ["src/**"], required },
          ],
          governedRoots: [".agent-pipeline.yml", "src/**"],
        },
      });
      const { runner } = shipRunner(config, "reviewer");
      expect(
        await executeCommand(["review", "scope", "--pr", "7"], {
          cwd: root,
          runner,
        }),
      ).toMatchObject({
        data: {
          tier: "full",
          namespaces: ["source", "governance"],
          requiredNamespaces: ["source", "governance"],
        },
      });
    },
  );

  it("trims the review scope payload to the required namespace on the trivial tier", async () => {
    const root = await workspace("review-scope-trivial");
    directories.push(root);
    const config = policyConfig({
      trivialTier: {
        enabled: true,
        namespace: "source",
        maxFiles: 3,
        maxLines: 40,
        neverTrivial: [],
      },
    });
    const { runner, verification } = shipRunner(
      config,
      "reviewer",
      [],
      undefined,
      narrativeBody,
    );
    const outcome = await executeCommand(["review", "scope", "--pr", "7"], {
      cwd: root,
      runner,
    });
    expect(outcome).toMatchObject({
      ok: true,
      data: {
        tier: "trivial",
        rubric: await reviewRubric("trivial"),
        shape: "pull-request",
        namespaces: ["source"],
        requiredNamespaces: ["source"],
        headSha,
        baseSha,
        policySha: baseSha,
        configDigest: configDigest(config),
        evidenceDigest: verification.digest,
        verification: {
          sha: headSha,
          evidenceDigest: verification.digest,
          verified: true,
        },
        authenticationMode: "strict",
        actorIndependenceEnforced: true,
        untrusted: {
          title: "PR",
          issue: {
            number: 9,
            title: "Original issue",
            body: "## Acceptance criteria\n\n- All tests pass.\n",
          },
          deviations: "None.",
        },
      },
    });
    const data = outcome.data as {
      untrusted: Record<string, unknown>;
      disallowedReviewers: string[];
    };
    expect(data.untrusted).not.toHaveProperty("body");
    expect(data.disallowedReviewers).toEqual(
      expect.arrayContaining(["builder"]),
    );
  });

  it("keeps the full namespace list and the PR body on the full tier", async () => {
    const root = await workspace("review-scope-full");
    directories.push(root);
    const config = policyConfig();
    const { runner, verification } = shipRunner(
      config,
      "reviewer",
      [],
      undefined,
      narrativeBody,
    );
    const outcome = await executeCommand(["review", "scope", "--pr", "7"], {
      cwd: root,
      runner,
    });
    expect(outcome).toMatchObject({
      ok: true,
      data: {
        tier: "full",
        rubric: await reviewRubric("full"),
        namespaces: ["source"],
        requiredNamespaces: ["source"],
        verification: {
          sha: headSha,
          evidenceDigest: verification.digest,
          verified: true,
        },
        untrusted: {
          title: "PR",
          body: narrativeBody,
          issue: {
            number: 9,
            title: "Original issue",
            body: "## Acceptance criteria\n\n- All tests pass.\n",
          },
          deviations: "None.",
        },
      },
    });
  });

  it.each(["full", "trivial"] as const)(
    "reports current-head verification after two pushes on the %s tier",
    async (tier) => {
      const root = await workspace(`review-scope-two-pushes-${tier}`);
      directories.push(root);
      const config = policyConfig({
        trivialTier: {
          enabled: tier === "trivial",
          namespace: "source",
          maxFiles: 3,
          maxLines: 40,
          neverTrivial: [],
        },
      });
      const fixture = shipRunner(config, "reviewer");
      const firstHeadSha = "1".repeat(40);
      const firstVerification = evidence(config, firstHeadSha);
      const firstBuild = BuildRecordSchema.parse({
        ...fixture.build,
        sha: firstHeadSha,
        evidenceDigest: firstVerification.digest,
      });
      const firstBuildMarker = encodeArtifact("build-record", firstBuild);
      const firstVerificationMarker = encodeArtifact(
        "verification",
        firstVerification,
      );
      fixture.comments.unshift(
        {
          id: 4,
          body: firstBuildMarker,
          created_at: firstBuild.createdAt,
          user: { login: "builder" },
        },
        {
          id: 5,
          body: firstVerificationMarker,
          created_at: firstVerification.createdAt,
          user: { login: "builder" },
        },
      );
      const notes =
        "## Notes\n\nFollow-up narrative.\n<!-- ordinary comment -->";
      fixture.setPullRequestBody(
        [
          narrativeBody,
          firstBuildMarker,
          firstVerificationMarker,
          "<!-- agent-pipeline:future-record:v2\n{}\n-->",
          notes,
        ].join("\n\n"),
      );

      const outcome = await executeCommand(
        ["review", "scope", "--pr", "7", "--namespace", "source"],
        { cwd: root, runner: fixture.runner },
      );
      expect(outcome).toMatchObject({
        ok: true,
        code: "OK",
        data: {
          headSha,
          tier,
          namespaces: ["source"],
          requiredNamespaces: ["source"],
          evidenceDigest: fixture.verification.digest,
          verification: {
            sha: headSha,
            evidenceDigest: fixture.verification.digest,
            verified: true,
          },
          untrusted: {
            deviations: "None.",
            ...(tier === "full"
              ? { body: [narrativeBody, "", "", "", notes].join("\n\n") }
              : {}),
          },
        },
      });
      const data = outcome.data as { untrusted: Record<string, unknown> };
      expect(JSON.stringify(data.untrusted)).not.toContain("agent-pipeline:");
      expect(JSON.stringify(data.untrusted)).not.toContain(firstHeadSha);
      if (tier === "trivial") {
        expect(data.untrusted).not.toHaveProperty("body");
      }
    },
  );

  it.each([
    ["build-record", "missing"],
    ["build-record", "stale"],
    ["verification", "missing"],
    ["verification", "stale"],
  ] as const)(
    "fails closed when the current trusted %s comment is %s",
    async (kind, state) => {
      const root = await workspace(`review-scope-${kind}-${state}`);
      directories.push(root);
      const config = policyConfig();
      const fixture = shipRunner(config, "reviewer");
      fixture.setPullRequestBody(
        [
          narrativeBody,
          encodeArtifact("build-record", fixture.build),
          encodeArtifact("verification", fixture.verification),
        ].join("\n\n"),
      );
      const index = fixture.comments.findIndex((comment) =>
        comment.body.includes(`<!-- agent-pipeline:${kind}:`),
      );
      expect(index).toBeGreaterThanOrEqual(0);
      if (state === "missing") {
        fixture.comments.splice(index, 1);
      } else {
        const firstVerification = evidence(config, "1".repeat(40));
        fixture.comments[index]!.body =
          kind === "build-record"
            ? encodeArtifact("build-record", {
                ...fixture.build,
                sha: firstVerification.sha,
                evidenceDigest: firstVerification.digest,
              })
            : encodeArtifact("verification", firstVerification);
      }

      await expect(
        executeCommand(["review", "scope", "--pr", "7"], {
          cwd: root,
          runner: fixture.runner,
        }),
      ).rejects.toMatchObject({
        outcome: {
          code: "BLOCKED",
          message:
            kind === "build-record"
              ? "Exactly one current trusted build identity is required"
              : "Exactly one current trusted verification artifact is required",
          data: { count: 0 },
        },
      });
    },
  );

  it("measures a real byte reduction in the review scope payload on the trivial tier", async () => {
    const trivialRoot = await workspace("review-scope-size-trivial");
    const fullRoot = await workspace("review-scope-size-full");
    directories.push(trivialRoot, fullRoot);
    const trivialConfig = policyConfig({
      trivialTier: {
        enabled: true,
        namespace: "source",
        maxFiles: 3,
        maxLines: 40,
        neverTrivial: [],
      },
    });
    const fullConfig = policyConfig();
    const trivial = shipRunner(
      trivialConfig,
      "reviewer",
      [],
      undefined,
      narrativeBody,
    );
    const full = shipRunner(
      fullConfig,
      "reviewer",
      [],
      undefined,
      narrativeBody,
    );
    const trivialOutcome = await executeCommand(
      ["review", "scope", "--pr", "7"],
      { cwd: trivialRoot, runner: trivial.runner },
    );
    const fullOutcome = await executeCommand(["review", "scope", "--pr", "7"], {
      cwd: fullRoot,
      runner: full.runner,
    });
    const trivialBytes = Buffer.byteLength(
      JSON.stringify(trivialOutcome.data),
      "utf8",
    );
    const fullBytes = Buffer.byteLength(
      JSON.stringify(fullOutcome.data),
      "utf8",
    );
    expect(trivialBytes).toBeLessThan(fullBytes);
  });
});

describe("review scope commit history", () => {
  const commitsEndpoint =
    "api --paginate --slurp repos/owner/repo/pulls/7/commits?per_page=100";
  const scopeWithCommits = async (name: string, commits?: unknown[]) => {
    const root = await workspace(name);
    directories.push(root);
    const { runner } = shipRunner(policyConfig(), "reviewer");
    const routed =
      commits === undefined
        ? runner
        : new RoutingRunner((request) =>
            (request.args ?? []).join(" ") === commitsEndpoint
              ? result(JSON.stringify([commits]))
              : runner.run(request),
          );
    return executeCommand(["review", "scope", "--pr", "7"], {
      cwd: root,
      runner: routed,
    });
  };

  it("returns the PR commits oldest first, ending at the reviewed head", async () => {
    const outcome = await scopeWithCommits("review-scope-commits");
    expect(outcome).toMatchObject({
      data: {
        commits: [
          {
            sha: headSha,
            parents: [baseSha],
            author: { name: "head", email: "head@example.com", login: null },
            committer: { name: "head", email: "head@example.com", login: null },
            subject: "Commit 1",
          },
        ],
      },
    });
  });

  it("fails closed when the commit history is empty", async () => {
    await expect(
      scopeWithCommits("review-scope-commits-empty", []),
    ).rejects.toMatchObject({
      outcome: { code: "MALFORMED", data: { count: 0 } },
    });
  });

  it("fails closed when the history may be truncated at the GitHub limit", async () => {
    const commits = pullRequestCommits(
      Array.from({ length: 249 }, (_, index) => `author-${index}`),
    );
    expect(commits).toHaveLength(250);
    await expect(
      scopeWithCommits("review-scope-commits-truncated", commits),
    ).rejects.toMatchObject({
      outcome: { code: "MALFORMED", data: { count: 250, max: 249 } },
    });
  });

  it("fails closed when the history does not end at the reviewed head", async () => {
    const commits = pullRequestCommits(["builder"]).slice(0, 1);
    await expect(
      scopeWithCommits("review-scope-commits-moved", commits),
    ).rejects.toMatchObject({ outcome: { code: "STALE" } });
  });

  it("fails closed when a commit entry is malformed", async () => {
    const [head] = pullRequestCommits([]);
    await expect(
      scopeWithCommits("review-scope-commits-malformed", [
        { ...head, commit: { message: "No identity" } },
      ]),
    ).rejects.toMatchObject({ outcome: { code: "MALFORMED" } });
  });
});

describe("deviations survive a reduced review", () => {
  it("extracts the section a builder wrote, without its trailing markers", () => {
    const body = [
      "Implements the export endpoint.",
      "",
      "## Deviations",
      "",
      "Used a stream rather than a buffer; the issue assumed a buffer.",
      "",
      "Closes #412",
      "",
      "<!-- agent-pipeline:build-record:v1",
      '{"kind":"build-record"}',
      "-->",
    ].join("\n");
    expect(deviationsFrom(body)).toBe(
      "Used a stream rather than a buffer; the issue assumed a buffer.",
    );
  });

  it("stops at the next heading rather than swallowing it", () => {
    const body = "## Deviations\n\nNone.\n\n## Notes\n\nunrelated\n";
    expect(deviationsFrom(body)).toBe("None.");
  });

  it("answers undefined when there is no section and when it is empty", () => {
    expect(deviationsFrom("just a body\n")).toBeUndefined();
    expect(deviationsFrom("## Deviations\n\n\nCloses #1\n")).toBeUndefined();
  });

  it("keeps a multi-line disclosure whole", () => {
    const body = "## Deviations\n\n- one\n- two\n\nCloses #9\n";
    expect(deviationsFrom(body)).toBe("- one\n- two");
  });

  it("removes every artifact without discarding disclosure text after it", () => {
    const body = [
      "## Deviations",
      "",
      "Used a stream.",
      "<!-- agent-pipeline:build-record:v1\n{}\n-->",
      "Kept the original API.",
      "<!--agent-pipeline:future-record:v2\n{}\n-->",
      "Closes #9",
    ].join("\n");
    expect(deviationsFrom(body)).toBe(
      "Used a stream.\n\nKept the original API.",
    );
  });

  it("does not read disclosure headings embedded in machine records", () => {
    expect(
      deviationsFrom(
        "<!-- agent-pipeline:future-record:v2\n## Deviations\n\nstale\n-->",
      ),
    ).toBeUndefined();
  });

  it("drops an unterminated artifact rather than exposing its payload", () => {
    expect(
      deviationsFrom(
        "## Deviations\n\nNone.\n<!-- agent-pipeline:build-record:v1\nstale",
      ),
    ).toBe("None.");
  });
});

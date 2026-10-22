import { afterEach, describe, expect, it } from "vitest";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  ClaimRecordSchema,
  RangeEvidenceSchema,
  RangeRecordSchema,
  RangeVerdictSchema,
  ReviewVerdictSchema,
  VerificationEvidenceSchema,
  decodeArtifact,
  encodeArtifact,
  evidenceDigest,
  rangeEvidenceDigest,
  type CommitRange,
} from "../src/artifacts.js";
import { executeCommand } from "../src/commands.js";
import {
  configDigest,
  configToYaml,
  type PipelineConfig,
} from "../src/config.js";
import { GitAdapter } from "../src/git.js";
import { GitHubAdapter } from "../src/github.js";
import { prepareRequiredReading } from "../src/required-reading.js";
import { reviewRubric } from "../src/review-rubric.js";
import { NodeProcessRunner, type ProcessRequest } from "../src/process.js";
import {
  cleanup,
  result,
  RoutingRunner,
  testConfig,
  workspace,
} from "./helpers.js";

const directories: string[] = [];
const policySha = "b".repeat(40);
const laneNonce = "11111111-1111-4111-8111-111111111111";
const tokenNonce = "22222222-2222-4222-8222-222222222222";
const builderRun = "33333333-3333-4333-8333-333333333333";
const reviewerRun = "55555555-5555-4555-8555-555555555555";
const claimTime = new Date("2026-08-19T09:50:00.000Z");

afterEach(async () => {
  await Promise.all(directories.splice(0).map(cleanup));
});

function rangeConfig(overrides: Partial<PipelineConfig> = {}): PipelineConfig {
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

interface Comment {
  id: number;
  body: string;
  created_at: string;
  user: { login: string };
}

async function rangeFixture(config: PipelineConfig = rangeConfig()) {
  const root = await workspace("range-review");
  directories.push(root);
  const nodeRunner = new NodeProcessRunner();
  const git = async (args: string[]) => {
    const response = await nodeRunner.run({ command: "git", args, cwd: root });
    if (response.exitCode !== 0) throw new Error(response.stderr);
    return response.stdout.trim();
  };
  const commit = async (file: string, content: string, message: string) => {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), content);
    await git(["add", "--", file]);
    await git(["commit", "--quiet", "--message", message]);
    return await git(["rev-parse", "HEAD"]);
  };
  await git(["init", "--quiet", "--initial-branch=main"]);
  await git(["config", "user.name", "Fixture"]);
  await git(["config", "user.email", "fixture@example.invalid"]);
  await git(["config", "commit.gpgsign", "false"]);
  await commit("README.md", "fixture\n", "initial");
  await commit("src/index.ts", "export const value = 1;\n", "source");
  const base = await git(["rev-parse", "HEAD"]);
  await git(["switch", "--quiet", "--create", "epic"]);
  const head = await commit(
    "src/index.ts",
    "export const value = 2;\n",
    "child change",
  );
  const adapter = new GitAdapter(nodeRunner, root);
  const sharedLogin = config.authentication?.mode === "shared-login";
  const builderWorker = sharedLogin
    ? { worker: { role: "builder" as const, runId: builderRun } }
    : {};
  const claim = ClaimRecordSchema.parse({
    version: 2,
    kind: "claim",
    action: "acquire",
    issue: 12,
    actor: "builder",
    laneNonce,
    tokenNonce,
    createdAt: "2026-08-19T09:45:00.000Z",
    expiresAt: "2026-08-19T10:00:00.000Z",
    policySha,
    configDigest: configDigest(config),
  });
  const comments: Comment[] = [
    {
      id: 1,
      body: encodeArtifact("claim", claim),
      created_at: claim.createdAt,
      user: { login: "builder" },
    },
  ];
  let labels = ["status:building"];
  const state = { actor: "reviewer" };
  const post = (body: string, login: string) => {
    const created = {
      id: comments.length + 1,
      body,
      created_at: "2026-08-19T10:01:00.000Z",
      user: { login },
    };
    comments.push(created);
    return created;
  };
  const range = async (baseSha: string, headSha: string) => ({
    branch: "epic",
    baseSha,
    headSha,
    contentDigest: await adapter.rangeContentDigest(baseSha, headSha),
  });
  const rangeEvidence = (commitRange: CommitRange) => {
    const unsigned = {
      version: 1 as const,
      kind: "range-evidence" as const,
      ...builderWorker,
      range: commitRange,
      issue: 12,
      actor: "builder",
      role: "builder" as const,
      policySha,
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
      createdAt: "2026-08-19T09:55:00.000Z",
    };
    return RangeEvidenceSchema.parse({
      ...unsigned,
      digest: rangeEvidenceDigest(unsigned),
    });
  };
  const recordBuild = (commitRange: CommitRange) => {
    const evidence = rangeEvidence(commitRange);
    const record = RangeRecordSchema.parse({
      version: 1,
      kind: "range-record",
      ...builderWorker,
      issue: 12,
      range: commitRange,
      claimant: "builder",
      builder: "builder",
      laneNonce,
      claimTokenNonce: tokenNonce,
      policySha,
      configDigest: configDigest(config),
      evidenceDigest: evidence.digest,
      createdAt: "2026-08-19T09:56:00.000Z",
    });
    post(
      [
        encodeArtifact("range-record", record),
        encodeArtifact("range-evidence", evidence),
      ].join("\n"),
      "builder",
    );
    return { record, evidence };
  };
  const runner = new RoutingRunner(async (request: ProcessRequest) => {
    const args = request.args ?? [];
    const joined = args.join(" ");
    if (request.command === "git" && joined === "remote get-url origin") {
      return result("https://github.com/owner/repo.git\n");
    }
    if (request.command === "git") return await nodeRunner.run(request);
    if (request.command === "node") return result("ok\n");
    if (joined === "api repos/owner/repo") {
      return result(JSON.stringify({ default_branch: "main" }));
    }
    if (joined === "api repos/owner/repo/commits/main") {
      return result(JSON.stringify({ sha: policySha }));
    }
    if (
      joined ===
      `api repos/owner/repo/contents/.agent-pipeline.yml?ref=${policySha}`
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
      return result(JSON.stringify({ login: state.actor }));
    }
    if (joined === "api repos/owner/repo/issues/12") {
      return result(
        JSON.stringify({
          number: 12,
          title: "Epic child",
          body: "## Acceptance criteria\n\n- It works.\n",
          state: "open",
          user: { login: "operator" },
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
    const commentRead =
      /^api repos\/owner\/repo\/issues\/comments\/(\d+)$/.exec(joined);
    if (commentRead !== null) {
      return result(
        JSON.stringify(
          comments.find((comment) => comment.id === Number(commentRead[1])),
        ),
      );
    }
    if (
      args.includes("--method") &&
      args.includes("POST") &&
      joined.includes("/issues/12/comments")
    ) {
      const body = (JSON.parse(request.input ?? "{}") as { body: string }).body;
      return result(JSON.stringify(post(body, state.actor)));
    }
    throw new Error(`Unexpected request: ${request.command} ${joined}`);
  });
  const run = (
    args: string[],
    environment?: Record<string, string>,
    clock?: Date,
  ) =>
    executeCommand(args, {
      cwd: root,
      runner,
      ...(environment === undefined ? {} : { environment }),
      ...(clock === undefined ? {} : { clock: { now: () => clock } }),
    });
  return {
    root,
    git,
    commit,
    adapter,
    base,
    head,
    comments,
    state,
    labels: () => labels,
    range,
    rangeEvidence,
    recordBuild,
    post,
    run,
    runner,
  };
}

const rangeArgs = (baseSha: string, headSha: string) => [
  "--issue",
  "12",
  "--branch",
  "epic",
  "--base",
  baseSha,
  "--head",
  headSha,
];

const approve = (baseSha: string, headSha: string, namespace = "source") => [
  "review",
  "post",
  ...rangeArgs(baseSha, headSha),
  "--namespace",
  namespace,
  "--verdict",
  "approve",
  "--summary",
  "Looks right",
];

describe("range-scoped review", () => {
  it.each(["full", "trivial"] as const)(
    "adds governance after tier reduction for ranges on the %s tier",
    async (tier) => {
      const config = rangeConfig({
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
      const f = await rangeFixture(config);
      f.recordBuild(await f.range(f.base, f.head));
      for (const namespace of ["source", "governance"]) {
        expect(
          await f.run([
            "review",
            "scope",
            ...rangeArgs(f.base, f.head),
            "--namespace",
            namespace,
          ]),
        ).toMatchObject({
          ok: true,
          data: {
            shape: "range",
            tier,
            namespaces: [namespace],
            requiredNamespaces:
              tier === "trivial"
                ? ["source", "governance"]
                : ["source", "audit", "governance"],
            rubric: await reviewRubric(tier, undefined, namespace),
          },
        });
      }
    },
  );

  it.each(["full", "trivial"] as const)(
    "preserves range requirements without a governed match on the %s tier",
    async (tier) => {
      for (const governedRoots of [
        undefined,
        [".agent-pipeline.yml", "docs/**"],
      ]) {
        const config = rangeConfig({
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
        const f = await rangeFixture(config);
        f.recordBuild(await f.range(f.base, f.head));
        expect(
          await f.run(["review", "scope", ...rangeArgs(f.base, f.head)]),
        ).toMatchObject({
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
    "uses base policy when a range edits governed roots (base enabled: %s)",
    async (baseEnabled) => {
      const reviews = {
        namespaces: [{ name: "source", paths: ["**"], required: true }],
      };
      const config = rangeConfig({
        reviews: {
          ...reviews,
          ...(baseEnabled ? { governedRoots: [".agent-pipeline.yml"] } : {}),
        },
      });
      const f = await rangeFixture(config);
      const changed = await f.commit(
        ".agent-pipeline.yml",
        configToYaml({
          ...config,
          reviews: {
            ...reviews,
            ...(baseEnabled ? {} : { governedRoots: [".agent-pipeline.yml"] }),
          },
        }),
        "change governed roots in the reviewed range",
      );
      f.recordBuild(await f.range(f.base, changed));
      expect(
        await f.run(["review", "scope", ...rangeArgs(f.base, changed)]),
      ).toMatchObject({
        data: {
          files: [".agent-pipeline.yml", "src/index.ts"],
          requiredNamespaces: baseEnabled
            ? ["source", "governance"]
            : ["source"],
        },
      });
      expect(
        f.runner.requests.some((request) =>
          request.args?.some((arg) =>
            arg.includes(`contents/.agent-pipeline.yml?ref=${changed}`),
          ),
        ),
      ).toBe(false);
    },
  );

  it("requires a governance verdict for the current range content", async () => {
    const config = rangeConfig({
      reviews: {
        ...testConfig().reviews,
        governedRoots: [".agent-pipeline.yml", "src/**"],
      },
    });
    const f = await rangeFixture(config);
    const range = await f.range(f.base, f.head);
    f.recordBuild(range);
    await f.run(approve(f.base, f.head));
    f.post(
      encodeArtifact(
        "range-verdict",
        RangeVerdictSchema.parse({
          ...decodeArtifact(f.comments.at(-1)!.body, "range-verdict"),
          namespace: "governance",
          range: { ...range, contentDigest: "e".repeat(64) },
        }),
      ),
      "reviewer",
    );
    await expect(
      f.run(["review", "check", ...rangeArgs(f.base, f.head)]),
    ).rejects.toMatchObject({
      outcome: {
        code: "BLOCKED",
        data: { missingVerdicts: ["governance"], namespace: "governance" },
      },
    });
    await f.run(approve(f.base, f.head, "governance"));
    expect(
      await f.run(["review", "check", ...rangeArgs(f.base, f.head)]),
    ).toMatchObject({
      ok: true,
      data: { requiredNamespaces: ["source", "governance"] },
    });
  });

  it("records acknowledged builder reading in range evidence and refuses unrecorded range approvals", async () => {
    const config = rangeConfig({ readFirst: ["README.md"] });
    const f = await rangeFixture(config);
    const stage = path.join(f.root, ".git", "reading-stage");
    await mkdir(stage);
    const runner = new RoutingRunner((request) => {
      if (
        request.args?.at(-1) ===
        `repos/owner/repo/contents/README.md?ref=${policySha}`
      ) {
        return result(
          JSON.stringify({
            type: "file",
            encoding: "base64",
            content: Buffer.from("fixture rules").toString("base64"),
            sha: "e".repeat(40),
          }),
        );
      }
      return f.runner.run(request);
    });
    const github = new GitHubAdapter(runner, "owner/repo", f.root);
    const reading = await prepareRequiredReading({
      policy: {
        repository: "owner/repo",
        refName: "main",
        commitSha: policySha,
        config,
        configDigest: configDigest(config),
      },
      issue: await github.getIssue(12),
      github,
      externalRunner: () => {
        throw new Error("No external source declared");
      },
      cwd: f.root,
      stageDirectory: stage,
    });
    try {
      const environment = { AGENT_PIPELINE_STAGE_DIRECTORY: stage };
      f.state.actor = "builder";
      const args = [
        "verify",
        "commands",
        "--issue",
        "12",
        "--lane-nonce",
        laneNonce,
        "--base",
        f.base,
        "--branch",
        "epic",
      ];
      await expect(f.run(args, environment, claimTime)).rejects.toMatchObject({
        outcome: { code: "BLOCKED" },
      });
      await expect(
        f.run(
          [...args, "--reading-digest", reading!.digest],
          environment,
          claimTime,
        ),
      ).resolves.toMatchObject({
        data: {
          evidence: {
            kind: "range-evidence",
            readingList: reading!.readingList,
          },
        },
      });
      f.state.actor = "reviewer";
      f.recordBuild(await f.range(f.base, f.head));
      await expect(
        f.run(["review", "scope", ...rangeArgs(f.base, f.head)], environment),
      ).resolves.toMatchObject({
        data: { verification: { readingVerdict: "request-changes" } },
      });
      await expect(
        f.run(
          [...approve(f.base, f.head), "--reading-digest", reading!.digest],
          environment,
        ),
      ).resolves.toMatchObject({
        data: {
          verdict: {
            verdict: "request-changes",
            readingList: reading!.readingList,
          },
        },
      });
      await expect(
        f.run(["review", "check", ...rangeArgs(f.base, f.head)]),
      ).rejects.toMatchObject({ outcome: { code: "BLOCKED" } });
    } finally {
      await chmod(path.join(stage, "reading"), 0o700);
    }
  });

  it("reports the range shape and never substitutes a pull request read", async () => {
    const f = await rangeFixture();
    const commitRange = await f.range(f.base, f.head);
    const { evidence } = f.recordBuild(commitRange);
    const scope = await f.run([
      "review",
      "scope",
      ...rangeArgs(f.base, f.head),
    ]);
    expect(scope).toMatchObject({
      ok: true,
      data: {
        shape: "range",
        issue: 12,
        range: commitRange,
        policySha,
        files: ["src/index.ts"],
        namespaces: ["source"],
        requiredNamespaces: ["source"],
        evidenceDigest: evidence.digest,
        commits: [{ sha: f.head, subject: "child change" }],
        actorIndependenceEnforced: true,
        disallowedReviewers: ["builder"],
      },
    });
    expect(Object.keys(scope.data as object)).toEqual(
      expect.arrayContaining(["rubric", "tier", "tierReasons", "untrusted"]),
    );
    for (const args of [
      ["review", "scope", "--pr", "7", ...rangeArgs(f.base, f.head)],
      ["review", "post", "--pr", "7", "--issue", "12"],
      ["review", "prepare", "--pr", "7", "--branch", "epic"],
      ["review", "scope", "--issue", "12", "--branch", "epic"],
      ["review", "check", "--pr", "7"],
      ["review", "check", "--issue", "12"],
      [
        "verify",
        "commands",
        "--issue",
        "12",
        "--lane-nonce",
        laneNonce,
        "--pr",
        "7",
        "--base",
        f.base,
      ],
    ]) {
      await expect(f.run(args)).rejects.toMatchObject({
        outcome: { code: "INVALID_INPUT" },
      });
    }
    await expect(
      f.run(["review", "scope", "--issue", "12", "--branch", "epic"]),
    ).rejects.toMatchObject({
      outcome: { data: { missing: ["base", "head"] } },
    });
  });

  it("acquires the range patch from local objects for an independent reviewer", async () => {
    const f = await rangeFixture();
    f.recordBuild(await f.range(f.base, f.head));
    const prepared = await f.run([
      "review",
      "prepare",
      ...rangeArgs(f.base, f.head),
    ]);
    expect(prepared).toMatchObject({
      ok: true,
      data: { shape: "range", files: ["src/index.ts"] },
    });
    f.state.actor = "builder";
    await expect(
      f.run(["review", "prepare", ...rangeArgs(f.base, f.head)]),
    ).rejects.toMatchObject({ outcome: { code: "UNAUTHORIZED" } });
  });

  it("keeps an approval across a content-preserving rebase and voids it on a content change", async () => {
    const f = await rangeFixture();
    f.recordBuild(await f.range(f.base, f.head));
    await expect(
      f.run(["review", "check", ...rangeArgs(f.base, f.head)]),
    ).rejects.toMatchObject({
      outcome: { code: "BLOCKED", data: { missingVerdicts: ["source"] } },
    });
    expect(await f.run(approve(f.base, f.head))).toMatchObject({
      ok: true,
      data: { shape: "range" },
    });
    expect(f.labels()).toEqual(["status:building"]);
    const approved = await f.run([
      "review",
      "check",
      ...rangeArgs(f.base, f.head),
    ]);
    expect(approved).toMatchObject({ ok: true, data: { shape: "range" } });

    await f.git(["switch", "--quiet", "main"]);
    const movedBase = await f.commit("README.md", "moved\n", "unrelated");
    await f.git(["switch", "--quiet", "epic"]);
    await f.git(["rebase", "--quiet", "main"]);
    const rebasedHead = await f.git(["rev-parse", "HEAD"]);
    const rebased = await f.run([
      "review",
      "check",
      ...rangeArgs(movedBase, rebasedHead),
    ]);
    expect(rebased).toMatchObject({
      ok: true,
      data: {
        shape: "range",
        contentDigest: (approved.data as { contentDigest: string })
          .contentDigest,
        verdicts: [
          { namespace: "source", range: { baseSha: f.base, headSha: f.head } },
        ],
      },
    });

    const changed = await f.commit(
      "src/index.ts",
      "export const value = 3;\n",
      "content change",
    );
    await expect(
      f.run(["review", "check", ...rangeArgs(movedBase, changed)]),
    ).rejects.toMatchObject({ outcome: { code: "BLOCKED" } });
    const changedRange = await f.range(movedBase, changed);
    f.recordBuild(changedRange);
    await expect(
      f.run(["review", "check", ...rangeArgs(movedBase, changed)]),
    ).rejects.toMatchObject({
      outcome: {
        code: "BLOCKED",
        data: {
          shape: "range",
          contentDigest: changedRange.contentDigest,
          missingVerdicts: ["source"],
        },
      },
    });
    expect(
      await f.run([
        ...approve(movedBase, changed).slice(0, -4),
        "--verdict",
        "request-changes",
        "--summary",
        "Value is wrong",
      ]),
    ).toMatchObject({ ok: true });
    expect(f.labels()).toEqual(["status:repair"]);
  });

  it("rejects the producing actor in strict mode", async () => {
    const config = rangeConfig();
    const f = await rangeFixture(config);
    f.recordBuild(await f.range(f.base, f.head));
    f.state.actor = "builder";
    await expect(
      f.run([...approve(f.base, f.head), "--dry-run"]),
    ).rejects.toMatchObject({ outcome: { code: "UNAUTHORIZED" } });
    // A builder verdict forged into the issue never counts as independent.
    f.post(
      encodeArtifact(
        "range-verdict",
        RangeVerdictSchema.parse({
          version: 1,
          kind: "range-verdict",
          issue: 12,
          range: await f.range(f.base, f.head),
          actor: "builder",
          role: "reviewer",
          policySha,
          configDigest: configDigest(config),
          namespace: "source",
          verdict: "approve",
          summary: "self approval",
          createdAt: "2026-08-19T10:01:00.000Z",
        }),
      ),
      "builder",
    );
    await expect(
      f.run(["review", "check", ...rangeArgs(f.base, f.head)]),
    ).rejects.toMatchObject({
      outcome: { code: "BLOCKED", data: { missingVerdicts: ["source"] } },
    });
    f.state.actor = "reviewer";
    expect(
      await f.run([...approve(f.base, f.head), "--dry-run"]),
    ).toMatchObject({ ok: true, code: "OK" });
  });

  it("rejects the producing worker run in shared-login mode", async () => {
    const config = rangeConfig({ authentication: { mode: "shared-login" } });
    config.roles.reviewers = ["builder"];
    const f = await rangeFixture(config);
    f.recordBuild(await f.range(f.base, f.head));
    f.state.actor = "builder";
    await expect(
      f.run(approve(f.base, f.head), {
        AGENT_PIPELINE_ROLE: "reviewer",
        AGENT_PIPELINE_WORKER_RUN_ID: builderRun,
      }),
    ).rejects.toMatchObject({ outcome: { code: "UNAUTHORIZED" } });
    expect(
      await f.run(approve(f.base, f.head), {
        AGENT_PIPELINE_ROLE: "reviewer",
        AGENT_PIPELINE_WORKER_RUN_ID: reviewerRun,
      }),
    ).toMatchObject({ ok: true });
    expect(
      await f.run(["review", "check", ...rangeArgs(f.base, f.head)]),
    ).toMatchObject({ ok: true });
  });

  it("never lets a pull request verdict satisfy a range check", async () => {
    const config = rangeConfig();
    const f = await rangeFixture(config);
    f.recordBuild(await f.range(f.base, f.head));
    const verdict = ReviewVerdictSchema.parse({
      version: 2,
      kind: "review-verdict",
      sha: f.head,
      actor: "reviewer",
      role: "reviewer",
      policySha,
      configDigest: configDigest(config),
      namespace: "source",
      verdict: "approve",
      summary: "approved",
      createdAt: "2026-08-19T10:01:00.000Z",
    });
    f.post(encodeArtifact("review-verdict", verdict), "reviewer");
    await expect(
      f.run(["review", "check", ...rangeArgs(f.base, f.head)]),
    ).rejects.toMatchObject({
      outcome: { code: "BLOCKED", data: { missingVerdicts: ["source"] } },
    });
  });

  it("verifies a range at its head and writes range evidence to Git-owned state", async () => {
    const f = await rangeFixture();
    f.state.actor = "builder";
    const verified = await f.run(
      [
        "verify",
        "commands",
        "--issue",
        "12",
        "--lane-nonce",
        laneNonce,
        "--base",
        f.base,
        "--branch",
        "epic",
      ],
      undefined,
      claimTime,
    );
    const commitRange = await f.range(f.base, f.head);
    expect(verified).toMatchObject({
      ok: true,
      data: {
        evidence: {
          kind: "range-evidence",
          range: commitRange,
          issue: 12,
          actor: "builder",
        },
      },
    });
    await expect(
      f.run(
        [
          "verify",
          "commands",
          "--issue",
          "12",
          "--lane-nonce",
          laneNonce,
          "--base",
          f.base,
          "--branch",
          "other",
        ],
        undefined,
        claimTime,
      ),
    ).rejects.toMatchObject({ outcome: { code: "BLOCKED" } });
  });

  it("posts range evidence on the issue only without --pr", async () => {
    const config = rangeConfig();
    const f = await rangeFixture(config);
    f.state.actor = "builder";
    const commitRange = await f.range(f.base, f.head);
    const files = await workspace("range-evidence");
    directories.push(files);
    const rangeFile = path.join(files, "range.json");
    await writeFile(rangeFile, JSON.stringify(f.rangeEvidence(commitRange)));
    const write = [
      "verify",
      "write",
      "--issue",
      "12",
      "--evidence",
      rangeFile,
      "--lane-nonce",
      laneNonce,
    ];
    expect(
      await f.run([...write, "--dry-run"], undefined, claimTime),
    ).toMatchObject({ ok: true, data: { planned: true } });
    expect(f.comments).toHaveLength(1);
    expect(await f.run(write, undefined, claimTime)).toMatchObject({
      ok: true,
      data: { shape: "range", contentDigest: commitRange.contentDigest },
    });
    const posted = f.comments.at(-1)!.body;
    expect(decodeArtifact(posted, "range-record")).toMatchObject({
      range: commitRange,
      laneNonce,
    });
    expect(decodeArtifact(posted, "range-evidence")).toMatchObject({
      range: commitRange,
    });
    expect(f.labels()).toEqual(["status:review"]);
    expect(await f.run(write, undefined, claimTime)).toMatchObject({
      ok: true,
      data: { idempotent: true },
    });
    expect(f.comments).toHaveLength(2);

    const unsigned = {
      version: 2 as const,
      kind: "verification" as const,
      sha: f.head,
      issue: 12,
      actor: "builder",
      role: "builder" as const,
      policySha,
      configDigest: configDigest(config),
      commands: [],
      createdAt: "2026-08-19T09:55:00.000Z",
    };
    const pullRequestFile = path.join(files, "pull-request.json");
    await writeFile(
      pullRequestFile,
      JSON.stringify(
        VerificationEvidenceSchema.parse({
          ...unsigned,
          digest: evidenceDigest(unsigned),
        }),
      ),
    );
    await expect(
      f.run(
        [...write.slice(0, 5), pullRequestFile, ...write.slice(6)],
        undefined,
        claimTime,
      ),
    ).rejects.toMatchObject({ outcome: { code: "INVALID_INPUT" } });
    await expect(
      f.run(
        [
          "verify",
          "write",
          "--pr",
          "7",
          "--evidence",
          rangeFile,
          "--lane-nonce",
          laneNonce,
        ],
        undefined,
        claimTime,
      ),
    ).rejects.toMatchObject({
      outcome: {
        code: "MALFORMED",
        message: "Verification evidence is invalid",
      },
    });
  });
});

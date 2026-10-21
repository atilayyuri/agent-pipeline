import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  decodeArtifact,
  encodeArtifact,
  type RetryStage,
} from "../src/artifacts.js";
import { configDigest, configToYaml } from "../src/config.js";
import { executeCommand } from "../src/commands.js";
import type { GitHubComment, GitHubPullRequest } from "../src/github.js";
import { OutcomeError } from "../src/outcome.js";
import {
  readRetryBudget,
  recordRetryStage,
  retryBudgetStop,
  type RetryStageUpdate,
} from "../src/retry-budget.js";
import { result, RoutingRunner, testConfig } from "./helpers.js";
import { readLaneSpend, spendCapReached } from "../src/spend.js";

const sha = "a".repeat(40);
const policySha = "b".repeat(40);
const nonce = "11111111-1111-4111-8111-111111111111";
const stageStarted = new Date("2026-10-16T10:00:00.000Z");
const afterLapse = new Date("2026-10-16T10:16:00.000Z");

// Frozen pre-spend v1 reader: extending the production schema would hide regressions.
const releasedRetryStageSchema = z
  .object({
    version: z.literal(1),
    kind: z.literal("retry-stage"),
    issue: z.number().int().positive(),
    stageId: z.string().uuid(),
    actor: z.string().min(1),
    role: z.enum([
      "triager",
      "planner",
      "plan-checker",
      "builder",
      "reviewer",
      "ci-healer",
      "shipper",
    ]),
    status: z.enum(["running", "completed", "machinery-failed", "stopped"]),
    code: z.string().min(1).max(100).optional(),
    createdAt: z.string().datetime({ offset: true }),
  })
  .strict();

function readReleasedRetryStage(body: string) {
  const prefix = "<!-- agent-pipeline:retry-stage:v1\n";
  const start = body.indexOf(prefix);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(body.indexOf(prefix, start + prefix.length)).toBe(-1);
  const end = body.indexOf("\n-->", start + prefix.length);
  expect(end).toBeGreaterThan(start);
  return releasedRetryStageSchema.parse(
    JSON.parse(body.slice(start + prefix.length, end)),
  );
}

function fixture() {
  const config = testConfig();
  const histories = new Map<number, GitHubComment[]>();
  const prs: GitHubPullRequest[] = [];
  let actor = "builder";
  let sequence = 0;
  const add = (number: number, body: string, author = actor) => {
    sequence += 1;
    const comment = {
      id: sequence,
      body,
      author,
      createdAt: new Date(Date.UTC(2026, 9, 16, 10, 0, sequence)).toISOString(),
    };
    const comments = histories.get(number) ?? [];
    comments.push(comment);
    histories.set(number, comments);
    return comment;
  };
  const adapter = {
    currentActor: () => Promise.resolve(actor),
    listIssueComments: (number: number) =>
      Promise.resolve(histories.get(number) ?? []),
    listPullRequests: () => Promise.resolve(prs),
    postComment: (number: number, body: string) =>
      Promise.resolve(add(number, body)),
    updateComment: (
      id: number,
      body: string,
      author: string,
      expectedBody?: string,
    ) => {
      const comment = [...histories.values()]
        .flat()
        .find((entry) => entry.id === id);
      if (
        comment === undefined ||
        comment.author !== author ||
        comment.body !== expectedBody
      ) {
        throw new OutcomeError("STALE", "Comment changed");
      }
      comment.body = body;
      return Promise.resolve(comment);
    },
  };
  const buildBody = (issue = 9) =>
    encodeArtifact("build-record", {
      version: 1,
      kind: "build-record",
      issue,
      sha,
      claimant: "builder",
      builder: "builder",
      laneNonce: nonce,
      claimTokenNonce: nonce,
      policySha,
      configDigest: "c".repeat(64),
      evidenceDigest: "d".repeat(64),
      createdAt: new Date().toISOString(),
    });
  const pr = (number = 7, issue = 9) => {
    const value: GitHubPullRequest = {
      number,
      title: "Repair",
      body: buildBody(issue),
      author: "builder",
      state: "open",
      labels: [],
      isDraft: false,
      headSha: sha,
      baseSha: policySha,
      headRef: "feature",
      baseRef: "main",
      autoMergeEnabled: false,
    };
    prs.push(value);
    return value;
  };
  const reject = (number = 7, author = "reviewer", range = false) =>
    add(
      number,
      range
        ? encodeArtifact("range-verdict", {
            version: 1,
            kind: "range-verdict",
            issue: number,
            range: {
              branch: "feature",
              baseSha: policySha,
              headSha: sha,
              contentDigest: "e".repeat(64),
            },
            actor: author,
            role: "reviewer",
            policySha,
            configDigest: "c".repeat(64),
            namespace: "source",
            verdict: "request-changes",
            summary: "Fix it",
            createdAt: new Date().toISOString(),
          })
        : encodeArtifact("review-verdict", {
            version: 2,
            kind: "review-verdict",
            sha,
            actor: author,
            role: "reviewer",
            policySha,
            configDigest: "c".repeat(64),
            namespace: "source",
            verdict: "request-changes",
            summary: "Fix it",
            createdAt: new Date().toISOString(),
          }),
      author,
    );
  const stage = (
    id: number,
    status: RetryStage["status"] = "machinery-failed",
  ): RetryStageUpdate => ({
    issue: 9,
    stageId: `${id.toString().padStart(8, "0")}-1111-4111-8111-111111111111`,
    role: "builder",
    status,
  });
  const claim = (
    action: "acquire" | "release" = "acquire",
    createdAt = "2026-10-16T09:59:00.000Z",
    expiresAt = "2026-10-16T10:14:00.000Z",
    laneNonce = nonce,
    tokenNonce = nonce,
  ) => {
    const comment = add(
      9,
      encodeArtifact("claim", {
        version: 2,
        kind: "claim",
        issue: 9,
        actor: "builder",
        action,
        createdAt,
        expiresAt,
        laneNonce,
        tokenNonce,
        policySha,
        configDigest: configDigest(config),
      }),
      "builder",
    );
    comment.createdAt = createdAt;
    return comment;
  };
  const reset = (author = "human") =>
    add(
      9,
      encodeArtifact("retry-reset", {
        version: 1,
        kind: "retry-reset",
        issue: 9,
        actor: author,
        reason: "Infrastructure repaired",
        createdAt: new Date().toISOString(),
      }),
      author,
    );
  return {
    config,
    histories,
    prs,
    adapter,
    add,
    pr,
    reject,
    stage,
    claim,
    reset,
    setActor: (value: string) => {
      actor = value;
    },
  };
}

function stageEnvironment(stage: RetryStageUpdate) {
  return {
    AGENT_PIPELINE_WORKER_RUN_ID: stage.stageId,
    AGENT_PIPELINE_ISSUE: String(stage.issue),
    AGENT_PIPELINE_ROLE: stage.role,
  };
}

describe("GitHub-backed lane retry budgets", () => {
  it("preserves rate-limit reset evidence instead of reporting unreadable budgets or spend", async () => {
    const f = fixture();
    const resetAt = "2026-10-21T13:32:00.000Z";
    const error = new OutcomeError("RATE_LIMITED", "limited", { resetAt });
    const adapter = {
      ...f.adapter,
      listIssueComments: () => Promise.reject(error),
    };
    await expect(readRetryBudget(adapter, 9, f.config)).rejects.toBe(error);
    await expect(readLaneSpend(adapter, 9, f.config)).rejects.toBe(error);
  });

  it.each(["completed", "machinery-failed", "stopped"] as const)(
    "keeps %s stage records readable by the released strict v1 reader",
    async (status) => {
      const f = fixture();
      const now = new Date();
      await recordRetryStage(f.adapter, f.config, f.stage(1, "running"), now);
      const comments = f.histories.get(9)!;
      expect(readReleasedRetryStage(comments[0]!.body).status).toBe("running");
      const update = {
        ...f.stage(1, status),
        code: "OK",
        usage: {
          source: "runtime" as const,
          aiCredits: { state: "present" as const, value: 123.456789123 },
        },
      };
      await recordRetryStage(f.adapter, f.config, update, now);
      await recordRetryStage(f.adapter, f.config, update, now);
      expect(comments).toHaveLength(1);
      expect(readReleasedRetryStage(comments[0]!.body)).toEqual({
        version: 1,
        kind: "retry-stage",
        actor: "builder",
        createdAt: now.toISOString(),
        ...f.stage(1, status),
        code: "OK",
      });
      expect(decodeArtifact(comments[0]!.body, "stage-usage")?.usage).toEqual(
        update.usage,
      );
      expect(await readRetryBudget(f.adapter, 9, f.config)).toMatchObject({
        state: "present",
        value: {
          machineryLaps: { used: status === "machinery-failed" ? 1 : 0 },
        },
      });
      expect(await readLaneSpend({ ...f.adapter }, 9, f.config)).toMatchObject({
        state: "present",
        value: {
          knownAiCredits: 123.456789123,
          unknownStages: 0,
          complete: true,
        },
      });
      await expect(
        recordRetryStage(
          f.adapter,
          f.config,
          {
            ...update,
            usage: {
              ...update.usage,
              aiCredits: { state: "present", value: 0 },
            },
          },
          now,
        ),
      ).rejects.toMatchObject({ outcome: { code: "CONFLICT" } });
    },
  );

  it("persists stage credits on GitHub across readers and never clears spend on a retry reset", async () => {
    const f = fixture();
    await recordRetryStage(
      f.adapter,
      f.config,
      f.stage(1, "running"),
      new Date(),
    );
    await recordRetryStage(
      f.adapter,
      f.config,
      {
        ...f.stage(1, "completed"),
        usage: {
          source: "runtime",
          aiCredits: { state: "present", value: 1_500 },
        },
      },
      new Date(),
    );
    await recordRetryStage(
      f.adapter,
      f.config,
      {
        ...f.stage(2, "stopped"),
        usage: {
          source: "runtime",
          aiCredits: { state: "present", value: 100 },
        },
      },
      new Date(),
    );
    await recordRetryStage(
      f.adapter,
      f.config,
      {
        ...f.stage(3, "completed"),
        usage: {
          source: "runtime",
          aiCredits: {
            state: "absent",
            reason: "Runtime has no credit accounting",
          },
        },
      },
      new Date(),
    );
    await recordRetryStage(
      f.adapter,
      f.config,
      {
        ...f.stage(4, "completed"),
        usage: {
          source: "runtime",
          aiCredits: { state: "unreadable", reason: "Malformed report" },
        },
      },
      new Date(),
    );
    await recordRetryStage(
      f.adapter,
      f.config,
      f.stage(5, "completed"),
      new Date(),
    );
    f.reset();
    const spend = await readLaneSpend({ ...f.adapter }, 9, f.config);
    expect(spend).toEqual({
      state: "present",
      value: {
        issue: 9,
        knownAiCredits: 1_600,
        capAiCredits: 2_000,
        unknownStages: 3,
        complete: false,
        budget: "warning",
      },
    });
    expect(spendCapReached(spend)).toBe(false);
    expect(await readRetryBudget(f.adapter, 9, f.config)).toMatchObject({
      state: "present",
      value: { machineryLaps: { used: 0, limit: 3 } },
    });
  });

  it("counts epic child stages on the root lane and ignores untrusted spend", async () => {
    const f = fixture();
    f.add(
      10,
      encodeArtifact("epic-child", {
        version: 1,
        kind: "epic-child",
        epic: 9,
        planDigest: "e".repeat(64),
        actor: "human",
        taskId: "child",
        createdAt: new Date().toISOString(),
      }),
      "human",
    );
    await recordRetryStage(
      f.adapter,
      f.config,
      {
        ...f.stage(1, "completed"),
        usage: {
          source: "runtime",
          aiCredits: { state: "present", value: 2_000 },
        },
      },
      new Date(),
    );
    f.add(9, "<!-- agent-pipeline:retry-stage:v1\n{}\n-->", "outsider");
    const spend = await readLaneSpend(f.adapter, 10, f.config);
    expect(spend).toMatchObject({
      state: "present",
      value: { issue: 9, knownAiCredits: 2_000, budget: "cap-reached" },
    });
    expect(spendCapReached(spend)).toBe(true);
  });

  it("marks unavailable spend history as unreadable, not a zero total or a spend stop", async () => {
    const f = fixture();
    const spend = await readLaneSpend(
      {
        listIssueComments: () =>
          Promise.reject(new OutcomeError("TRANSIENT", "Offline")),
      },
      9,
      f.config,
    );
    expect(spend).toEqual({
      state: "unreadable",
      reason: "TRANSIENT: Offline",
    });
    expect(spendCapReached(spend)).toBe(false);
  });

  it("does not turn malformed cost into a retry-history failure or an under-budget claim", async () => {
    const f = fixture();
    const stage = {
      version: 1,
      kind: "retry-stage",
      actor: "builder",
      createdAt: new Date().toISOString(),
      ...f.stage(1, "completed"),
    };
    f.add(
      9,
      `${encodeArtifact("retry-stage", stage)}\n<!-- agent-pipeline:stage-usage:v1\n${JSON.stringify(
        {
          version: 1,
          kind: "stage-usage",
          issue: stage.issue,
          stageId: stage.stageId,
          actor: stage.actor,
          role: stage.role,
          createdAt: stage.createdAt,
          usage: {
            source: "runtime",
            aiCredits: { state: "present", value: -1 },
          },
        },
      )}\n-->`,
    );
    expect(await readRetryBudget(f.adapter, 9, f.config)).toMatchObject({
      state: "present",
    });
    expect(await readLaneSpend(f.adapter, 9, f.config)).toMatchObject({
      state: "present",
      value: { unknownStages: 1, complete: false, budget: "incomplete" },
    });
  });

  it.each([
    { issue: 10 },
    { stageId: "22222222-1111-4111-8111-111111111111" },
    { actor: "reviewer" },
    { role: "reviewer" },
    { createdAt: "2026-10-16T00:00:00.000Z" },
  ])("rejects usage with mismatched stage identity: %j", async (mismatch) => {
    const f = fixture();
    await recordRetryStage(
      f.adapter,
      f.config,
      {
        ...f.stage(1, "completed"),
        usage: {
          source: "runtime",
          aiCredits: { state: "present", value: 100 },
        },
      },
      new Date("2026-10-20T00:00:00.000Z"),
    );
    const comment = f.histories.get(9)![0]!;
    const stage = decodeArtifact(comment.body, "retry-stage")!;
    const usage = decodeArtifact(comment.body, "stage-usage")!;
    comment.body = [
      encodeArtifact("retry-stage", stage),
      encodeArtifact("stage-usage", { ...usage, ...mismatch }),
    ].join("\n");
    expect(await readLaneSpend(f.adapter, 9, f.config)).toEqual({
      state: "unreadable",
      reason: "MALFORMED: Spend usage identity is invalid",
    });
    expect(await readRetryBudget(f.adapter, 9, f.config)).toMatchObject({
      state: "present",
    });
  });

  it("reads proven zero with independently configurable limits", async () => {
    const f = fixture();
    f.config.retryBudgets = { repairRounds: 4, machineryLaps: 2 };
    expect(await readRetryBudget(f.adapter, 9, f.config)).toEqual({
      state: "present",
      value: {
        issue: 9,
        repairRounds: { used: 0, limit: 4 },
        machineryLaps: { used: 0, limit: 2 },
      },
    });
  });

  it("counts each historical rejecting verdict across heads, namespaces and closed PRs", async () => {
    const f = fixture();
    f.pr().state = "closed";
    f.pr(8);
    const first = f.reject();
    f.reject();
    f.reject(8);
    f.reject(8, "outsider");
    f.histories.get(7)!.push(first);
    const reading = await readRetryBudget(f.adapter, 9, f.config);
    expect(reading).toMatchObject({
      state: "present",
      value: {
        repairRounds: { used: 3, limit: 3 },
        machineryLaps: { used: 0, limit: 3 },
      },
    });
    expect(retryBudgetStop(reading)).toBe("repair-budget-spent");
    expect(await readRetryBudget({ ...f.adapter }, 9, f.config)).toEqual(
      reading,
    );
  });

  it("reserves a stage before launch, fails closed on interruption and counts only infrastructure failures", async () => {
    const f = fixture();
    await recordRetryStage(
      f.adapter,
      f.config,
      f.stage(1, "running"),
      new Date(),
    );
    expect(retryBudgetStop(await readRetryBudget(f.adapter, 9, f.config))).toBe(
      "retry-budget-unreadable",
    );
    await recordRetryStage(
      f.adapter,
      f.config,
      f.stage(1, "completed"),
      new Date(),
    );
    await recordRetryStage(
      f.adapter,
      f.config,
      f.stage(2, "stopped"),
      new Date(),
    );
    for (const id of [3, 4, 5]) {
      await recordRetryStage(f.adapter, f.config, f.stage(id), new Date());
    }
    await recordRetryStage(f.adapter, f.config, f.stage(5), new Date());
    const reading = await readRetryBudget(f.adapter, 9, f.config);
    expect(reading).toMatchObject({
      state: "present",
      value: {
        repairRounds: { used: 0 },
        machineryLaps: { used: 3, limit: 3 },
      },
    });
    expect(retryBudgetStop(reading)).toBe("machinery-budget-spent");
    await expect(
      recordRetryStage(f.adapter, f.config, f.stage(6, "running"), new Date()),
    ).rejects.toMatchObject({
      outcome: { code: "BLOCKED", message: "machinery-budget-spent" },
    });
    await expect(
      recordRetryStage(
        f.adapter,
        f.config,
        f.stage(5, "completed"),
        new Date(),
      ),
    ).rejects.toMatchObject({ outcome: { code: "CONFLICT" } });
  });

  it.each(["lapsed", "released"] as const)(
    "counts an unfinished stage with a %s claim as one machinery failure without rewriting v1 history",
    async (state) => {
      const f = fixture();
      f.claim();
      await recordRetryStage(
        f.adapter,
        f.config,
        f.stage(1, "running"),
        stageStarted,
      );
      if (state === "released") f.claim("release", "2026-10-16T10:05:00.000Z");
      const bodies = f.histories.get(9)!.map((comment) => comment.body);
      const reading = await readRetryBudget(f.adapter, 9, f.config, {
        now:
          state === "lapsed"
            ? afterLapse
            : new Date("2026-10-16T10:06:00.000Z"),
      });
      expect(reading).toMatchObject({
        state: "present",
        value: { repairRounds: { used: 0 }, machineryLaps: { used: 1 } },
      });
      expect(retryBudgetStop(reading)).toBeUndefined();
      expect(f.histories.get(9)!.map((comment) => comment.body)).toEqual(
        bodies,
      );
      expect(readReleasedRetryStage(bodies[1]!).status).toBe("running");
    },
  );

  it.each([
    "live",
    "missing",
    "ambiguous",
    "wrong-policy",
    "same-lane-live",
    "released-before-start",
  ] as const)(
    "keeps an unfinished stage unreadable when its claim association is %s",
    async (state) => {
      const f = fixture();
      if (state !== "missing") f.claim();
      await recordRetryStage(
        f.adapter,
        f.config,
        f.stage(1, "running"),
        stageStarted,
      );
      if (state === "ambiguous")
        f.claim(
          "acquire",
          "2026-10-16T09:59:30.000Z",
          "2026-10-16T10:14:30.000Z",
          "22222222-2222-4222-8222-222222222222",
          "22222222-2222-4222-8222-222222222222",
        );
      if (state === "wrong-policy") f.config.retryBudgets.machineryLaps += 1;
      if (state === "same-lane-live")
        f.claim(
          "acquire",
          "2026-10-16T10:15:00.000Z",
          "2026-10-16T10:30:00.000Z",
          nonce,
          "22222222-2222-4222-8222-222222222222",
        );
      if (state === "released-before-start")
        f.claim("release", "2026-10-16T09:59:30.000Z");
      const reading = await readRetryBudget(f.adapter, 9, f.config, {
        now:
          state === "live" ? new Date("2026-10-16T10:01:00.000Z") : afterLapse,
      });
      expect(reading).toEqual({
        state: "unreadable",
        reason: "UNKNOWN: A stage has no durable terminal outcome",
      });
    },
  );

  it("exempts only the caller's running reservation without resetting either budget", async () => {
    const f = fixture();
    f.pr();
    f.reject();
    await recordRetryStage(f.adapter, f.config, f.stage(1), new Date());
    const own = f.stage(2, "running");
    await recordRetryStage(f.adapter, f.config, own, new Date());
    const options = { environment: stageEnvironment(own) };
    expect(await readRetryBudget(f.adapter, 9, f.config, options)).toEqual({
      state: "present",
      value: {
        issue: 9,
        repairRounds: { used: 1, limit: 3 },
        machineryLaps: { used: 1, limit: 3 },
      },
    });
    await recordRetryStage(f.adapter, f.config, f.stage(2), new Date());
    expect(
      await readRetryBudget(f.adapter, 9, f.config, options),
    ).toMatchObject({
      state: "present",
      value: { machineryLaps: { used: 2 } },
    });
  });

  it("counts an abandoned stage while exempting the current worker's reservation", async () => {
    const f = fixture();
    f.claim();
    await recordRetryStage(
      f.adapter,
      f.config,
      f.stage(1, "running"),
      stageStarted,
    );
    f.claim(
      "acquire",
      "2026-10-16T10:15:00.000Z",
      "2026-10-16T10:30:00.000Z",
      "22222222-2222-4222-8222-222222222222",
      "22222222-2222-4222-8222-222222222222",
    );
    const own = f.stage(2, "running");
    await recordRetryStage(f.adapter, f.config, own, afterLapse);
    expect(
      await readRetryBudget(f.adapter, 9, f.config, {
        now: afterLapse,
        environment: stageEnvironment(own),
      }),
    ).toMatchObject({
      state: "present",
      value: { machineryLaps: { used: 1 }, repairRounds: { used: 0 } },
    });
  });

  it.each([
    {},
    { AGENT_PIPELINE_WORKER_RUN_ID: undefined },
    { AGENT_PIPELINE_WORKER_RUN_ID: "not-a-uuid" },
    { AGENT_PIPELINE_WORKER_RUN_ID: nonce },
    { AGENT_PIPELINE_ISSUE: undefined },
    { AGENT_PIPELINE_ISSUE: "10" },
    { AGENT_PIPELINE_ROLE: undefined },
    { AGENT_PIPELINE_ROLE: "reviewer" },
    { AGENT_PIPELINE_EPIC: "10" },
  ])(
    "fails closed when the caller does not match its running stage: %j",
    async (mismatch) => {
      const f = fixture();
      const own = f.stage(1, "running");
      await recordRetryStage(f.adapter, f.config, own, new Date());
      const environment =
        Object.keys(mismatch).length === 0
          ? {}
          : { ...stageEnvironment(own), ...mismatch };
      expect(
        await readRetryBudget(f.adapter, 9, f.config, { environment }),
      ).toEqual({
        state: "unreadable",
        reason: "UNKNOWN: A stage has no durable terminal outcome",
      });
    },
  );

  it("does not let a new lane erase an abandoned stage or bypass the machinery limit", async () => {
    const f = fixture();
    f.claim();
    for (const id of [1, 2, 3]) {
      f.add(
        9,
        encodeArtifact("retry-stage", {
          version: 1,
          kind: "retry-stage",
          actor: "builder",
          ...f.stage(id, "running"),
          createdAt: stageStarted.toISOString(),
        }),
      );
    }
    f.claim(
      "acquire",
      "2026-10-16T10:15:00.000Z",
      "2026-10-16T10:30:00.000Z",
      "22222222-2222-4222-8222-222222222222",
      "22222222-2222-4222-8222-222222222222",
    );
    const reading = await readRetryBudget(f.adapter, 9, f.config, {
      now: afterLapse,
    });
    expect(reading).toMatchObject({
      state: "present",
      value: { machineryLaps: { used: 3, limit: 3 } },
    });
    expect(retryBudgetStop(reading)).toBe("machinery-budget-spent");
    await expect(
      recordRetryStage(f.adapter, f.config, f.stage(4, "running"), afterLapse),
    ).rejects.toMatchObject({
      outcome: { code: "BLOCKED", message: "machinery-budget-spent" },
    });
  });

  it("authenticates the caller instead of trusting a matching stage ID alone", async () => {
    const f = fixture();
    const own = f.stage(1, "running");
    await recordRetryStage(f.adapter, f.config, own, new Date());
    const options = { environment: stageEnvironment(own) };
    f.setActor("reviewer");
    expect(await readRetryBudget(f.adapter, 9, f.config, options)).toEqual({
      state: "unreadable",
      reason: "UNKNOWN: A stage has no durable terminal outcome",
    });
    expect(
      await readRetryBudget(
        {
          ...f.adapter,
          currentActor: () =>
            Promise.reject(new OutcomeError("TRANSIENT", "Actor unreadable")),
        },
        9,
        f.config,
        options,
      ),
    ).toEqual({
      state: "unreadable",
      reason: "TRANSIENT: Actor unreadable",
    });
  });

  it.each([false, true])(
    "still rejects a foreign running stage (foreign first: %s)",
    async (foreignFirst) => {
      const f = fixture();
      const own = f.stage(1, "running");
      const foreign = f.stage(2, "running");
      for (const stage of foreignFirst ? [foreign, own] : [own, foreign]) {
        f.add(
          9,
          encodeArtifact("retry-stage", {
            version: 1,
            kind: "retry-stage",
            ...stage,
            actor: "builder",
            createdAt: new Date().toISOString(),
          }),
        );
      }
      expect(
        await readRetryBudget(f.adapter, 9, f.config, {
          environment: stageEnvironment(own),
        }),
      ).toEqual({
        state: "unreadable",
        reason: "UNKNOWN: A stage has no durable terminal outcome",
      });
    },
  );

  it.each(["duplicate", "malformed", "identity"] as const)(
    "still rejects %s records matching the caller's stage",
    async (mode) => {
      const f = fixture();
      const own = f.stage(1, "running");
      await recordRetryStage(f.adapter, f.config, own, new Date());
      const comment = f.histories.get(9)![0]!;
      if (mode === "duplicate") f.add(9, comment.body);
      else {
        const stage = decodeArtifact(comment.body, "retry-stage")!;
        comment.body =
          mode === "malformed"
            ? comment.body.replace('"status":"running"', '"status":"invalid"')
            : encodeArtifact("retry-stage", { ...stage, actor: "reviewer" });
      }
      const reading = await readRetryBudget(f.adapter, 9, f.config, {
        environment: stageEnvironment(own),
      });
      expect(reading.state).toBe("unreadable");
      if (reading.state !== "unreadable")
        throw new Error("Expected an unreadable retry budget");
      expect(reading.reason).toMatch(
        mode === "duplicate" ? /^CONFLICT:/ : /^MALFORMED:/,
      );
    },
  );

  it("only honors a human reset, clears both counters and retains later failures", async () => {
    const f = fixture();
    f.pr();
    f.reject();
    await recordRetryStage(f.adapter, f.config, f.stage(1), new Date());
    f.reset("builder");
    expect(await readRetryBudget(f.adapter, 9, f.config)).toMatchObject({
      state: "present",
      value: { repairRounds: { used: 1 }, machineryLaps: { used: 1 } },
    });
    f.reset();
    expect(await readRetryBudget(f.adapter, 9, f.config)).toMatchObject({
      state: "present",
      value: { repairRounds: { used: 0 }, machineryLaps: { used: 0 } },
    });
    f.reject();
    await recordRetryStage(f.adapter, f.config, f.stage(2), new Date());
    expect(await readRetryBudget(f.adapter, 9, f.config)).toMatchObject({
      state: "present",
      value: { repairRounds: { used: 1 }, machineryLaps: { used: 1 } },
    });
  });

  it("counts epic child ranges and the final PR on the same lane", async () => {
    const f = fixture();
    f.add(
      9,
      encodeArtifact("epic-children", {
        version: 1,
        kind: "epic-children",
        epic: 9,
        planDigest: "e".repeat(64),
        actor: "human",
        children: [{ taskId: "child", issue: 10 }],
        createdAt: new Date().toISOString(),
      }),
      "human",
    );
    f.add(
      10,
      encodeArtifact("epic-child", {
        version: 1,
        kind: "epic-child",
        epic: 9,
        planDigest: "e".repeat(64),
        actor: "human",
        taskId: "child",
        createdAt: new Date().toISOString(),
      }),
      "human",
    );
    f.pr();
    f.reject(10, "reviewer", true);
    f.reject();
    expect(await readRetryBudget(f.adapter, 10, f.config)).toMatchObject({
      state: "present",
      value: { issue: 9, repairRounds: { used: 2 } },
    });
    const own = f.stage(1, "running");
    await recordRetryStage(f.adapter, f.config, own, new Date());
    const environment = {
      ...stageEnvironment(own),
      AGENT_PIPELINE_ISSUE: "10",
      AGENT_PIPELINE_EPIC: "9",
    };
    for (const issue of [9, 10]) {
      expect(
        await readRetryBudget(f.adapter, issue, f.config, { environment }),
      ).toMatchObject({
        state: "present",
        value: { issue: 9, repairRounds: { used: 2 } },
      });
    }
    f.reset();
    expect(await readRetryBudget(f.adapter, 9, f.config)).toMatchObject({
      state: "present",
      value: { repairRounds: { used: 0 } },
    });
  });

  it("fails closed on unreadable history, malformed trusted markers and unfinished stage writes", async () => {
    const f = fixture();
    const unavailable = {
      ...f.adapter,
      listPullRequests: () =>
        Promise.reject(new OutcomeError("TRANSIENT", "Offline")),
    };
    expect(await readRetryBudget(unavailable, 9, f.config)).toEqual({
      state: "unreadable",
      reason: "TRANSIENT: Offline",
    });
    f.add(9, "<!-- agent-pipeline:retry-stage:v1\n{}\n-->");
    expect(retryBudgetStop(await readRetryBudget(f.adapter, 9, f.config))).toBe(
      "retry-budget-unreadable",
    );
    await expect(
      recordRetryStage(f.adapter, f.config, f.stage(1, "running"), new Date()),
    ).rejects.toMatchObject({ outcome: { code: "MALFORMED" } });
    f.reset();
    await recordRetryStage(
      f.adapter,
      f.config,
      f.stage(1, "running"),
      new Date(),
    );
    const failedWrite = {
      ...f.adapter,
      updateComment: () =>
        Promise.reject(new OutcomeError("UNKNOWN", "Write not confirmed")),
    };
    await expect(
      recordRetryStage(failedWrite, f.config, f.stage(1), new Date()),
    ).rejects.toMatchObject({ outcome: { code: "UNKNOWN" } });
    expect(retryBudgetStop(await readRetryBudget(f.adapter, 9, f.config))).toBe(
      "retry-budget-unreadable",
    );
  });
});

describe("retry routing, status and human-only reset", () => {
  function commands(
    f: ReturnType<typeof fixture>,
    environment: Readonly<Record<string, string | undefined>> = {},
  ) {
    const runner = new RoutingRunner(async (request) => {
      const args = request.args ?? [];
      const endpoint = args.find((arg) => arg.startsWith("repos/"));
      if (request.command === "git")
        return result("https://github.com/owner/repo.git");
      if (args.join(" ") === "api user")
        return result(
          JSON.stringify({ login: await f.adapter.currentActor() }),
        );
      if (endpoint === "repos/owner/repo")
        return result(JSON.stringify({ default_branch: "main" }));
      if (endpoint === "repos/owner/repo/commits/main")
        return result(JSON.stringify({ sha: policySha }));
      if (endpoint?.includes("/contents/.agent-pipeline.yml"))
        return result(
          JSON.stringify({
            type: "file",
            encoding: "base64",
            content: Buffer.from(configToYaml(f.config)).toString("base64"),
            sha,
          }),
        );
      if (endpoint?.includes("/pulls?"))
        return result(
          JSON.stringify([
            f.prs.map((pr) => ({
              ...pr,
              author: { login: pr.author },
              user: { login: pr.author },
              head: { sha: pr.headSha, ref: pr.headRef },
              base: { sha: pr.baseSha, ref: pr.baseRef },
            })),
          ]),
        );
      if (endpoint === "repos/owner/repo/pulls/7") {
        const pr = f.prs.find((entry) => entry.number === 7)!;
        return result(
          JSON.stringify({
            ...pr,
            author: { login: pr.author },
            user: { login: pr.author },
            head: { sha: pr.headSha, ref: pr.headRef },
            base: { sha: pr.baseSha, ref: pr.baseRef },
          }),
        );
      }
      const commentId = /\/issues\/comments\/(\d+)$/.exec(endpoint ?? "");
      if (commentId !== null) {
        const comment = [...f.histories.values()]
          .flat()
          .find((item) => item.id === Number(commentId[1]))!;
        return result(
          JSON.stringify({
            id: comment.id,
            body: comment.body,
            created_at: comment.createdAt,
            user: { login: comment.author },
          }),
        );
      }
      const comments = /\/issues\/(\d+)\/comments/.exec(endpoint ?? "");
      if (comments !== null) {
        const number = Number(comments[1]);
        if (args.includes("POST")) {
          const { body } = JSON.parse(request.input!) as { body: string };
          const comment = f.add(number, body, await f.adapter.currentActor());
          return result(
            JSON.stringify({
              id: comment.id,
              body,
              created_at: comment.createdAt,
              user: { login: comment.author },
            }),
          );
        }
        return result(
          JSON.stringify([
            (f.histories.get(number) ?? []).map((comment) => ({
              id: comment.id,
              body: comment.body,
              created_at: comment.createdAt,
              user: { login: comment.author },
            })),
          ]),
        );
      }
      if (endpoint === "repos/owner/repo/issues/9")
        return result(
          JSON.stringify({
            number: 9,
            title: "Lane",
            body: "",
            state: "open",
            labels: ["status:repair"],
          }),
        );
      if (endpoint === "repos/owner/repo/issues/7")
        return result(
          JSON.stringify({
            number: 7,
            title: "Repair",
            state: "open",
            labels: [],
            pull_request: {},
          }),
        );
      throw new Error(`Unexpected request: ${args.join(" ")}`);
    });
    return (args: string[]) =>
      executeCommand(args, {
        cwd: process.cwd(),
        runner,
        clock: { now: () => afterLapse },
        environment,
      });
  }

  it.each(["lapsed", "released", "settled"] as const)(
    "routes a renewal-failed stage back to builder after its claim is %s",
    async (state) => {
      const f = fixture();
      f.claim();
      await recordRetryStage(
        f.adapter,
        f.config,
        f.stage(1, "running"),
        stageStarted,
      );
      if (state !== "lapsed") f.claim("release", "2026-10-16T10:05:00.000Z");
      if (state === "settled")
        await recordRetryStage(
          f.adapter,
          f.config,
          {
            ...f.stage(1, "machinery-failed"),
            code: "STALE",
          },
          afterLapse,
        );
      const invoke = commands(f);
      expect(
        await invoke(["operate", "next-state", "--issue", "9"]),
      ).toMatchObject({
        ok: true,
        code: "OK",
        data: {
          next: "builder",
          stop: null,
          retryBudget: {
            state: "present",
            value: { machineryLaps: { used: 1 } },
          },
        },
      });
      expect(await invoke(["status", "9"])).toMatchObject({
        data: { retryBudget: { value: { machineryLaps: { used: 1 } } } },
      });
    },
  );
  it("routes the builder inside its own running stage, reproducing the 2026-10-21 failure", async () => {
    const f = fixture();
    const own = {
      ...f.stage(1, "running"),
      stageId: "efe8fb13-1241-42d5-a074-9c8cf48e685d",
    };
    await recordRetryStage(
      f.adapter,
      f.config,
      own,
      new Date("2026-10-21T08:52:58Z"),
    );
    const invoke = commands(f, stageEnvironment(own));
    expect(await invoke(["operate", "next-state", "9"])).toMatchObject({
      code: "OK",
      data: {
        next: "builder",
        stop: null,
        retryBudget: {
          state: "present",
          value: { machineryLaps: { used: 0 } },
        },
      },
    });
    expect(await invoke(["status", "9"])).toMatchObject({
      data: { retryBudget: { state: "present" } },
    });
    f.pr().isDraft = true;
    expect(await invoke(["operate", "next-state", "--pr", "7"])).toMatchObject({
      data: { next: "builder", stop: null },
    });
    expect(await invoke(["status", "7"])).toMatchObject({
      data: { retryBudget: { state: "present" } },
    });
    expect(await commands(f)(["operate", "next-state", "9"])).toMatchObject({
      data: { next: null, stop: "retry-budget-unreadable" },
    });
    expect(f.histories.get(9)).toHaveLength(1);
    expect(readReleasedRetryStage(f.histories.get(9)![0]!.body).status).toBe(
      "running",
    );
  });

  it.each([
    { credits: 1_599.999999999, budget: "under-budget", stop: null },
    { credits: 1_600, budget: "warning", stop: null },
    { credits: 1_999.999999999, budget: "warning", stop: null },
    { credits: 2_000, budget: "cap-reached", stop: "spend-cap-reached" },
    { credits: 2_001, budget: "cap-reached", stop: "spend-cap-reached" },
  ])(
    "routes at the exact $credits AI credit threshold",
    async ({ credits, budget, stop }) => {
      const f = fixture();
      await recordRetryStage(
        f.adapter,
        f.config,
        {
          ...f.stage(1, "completed"),
          usage: {
            source: "runtime",
            aiCredits: { state: "present", value: credits },
          },
        },
        new Date(),
      );
      const invoke = commands(f);
      expect(
        await invoke(["operate", "next-state", "--issue", "9"]),
      ).toMatchObject({
        code: "OK",
        data: { next: stop === null ? "builder" : null, stop },
      });
      expect(await invoke(["status", "9"])).toMatchObject({
        data: {
          spend: {
            state: "present",
            value: {
              knownAiCredits: credits,
              capAiCredits: 2_000,
              complete: true,
              unknownStages: 0,
              budget,
            },
          },
        },
      });
    },
  );

  it("keeps absent/unreadable costs running, reports the unknown-stage count, and gates PRs at the same known cap", async () => {
    const f = fixture();
    for (const [id, state] of [
      [1, "absent"],
      [2, "unreadable"],
    ] as const) {
      await recordRetryStage(
        f.adapter,
        f.config,
        {
          ...f.stage(id, "completed"),
          usage: {
            source: "runtime",
            aiCredits: { state, reason: "No billed accounting" },
          },
        },
        new Date(),
      );
    }
    const invoke = commands(f);
    expect(
      await invoke(["operate", "next-state", "--issue", "9"]),
    ).toMatchObject({
      data: {
        next: "builder",
        stop: null,
        spend: {
          state: "present",
          value: { complete: false, unknownStages: 2, budget: "incomplete" },
        },
      },
    });
    expect(await invoke(["status", "9"])).toMatchObject({
      data: {
        spend: {
          value: {
            knownAiCredits: 0,
            capAiCredits: 2_000,
            unknownStages: 2,
            budget: "incomplete",
          },
        },
      },
    });
    await recordRetryStage(
      f.adapter,
      f.config,
      {
        ...f.stage(3, "completed"),
        usage: {
          source: "runtime",
          aiCredits: { state: "present", value: 2_000 },
        },
      },
      new Date(),
    );
    f.pr();
    expect(await invoke(["operate", "next-state", "--pr", "7"])).toMatchObject({
      data: {
        next: null,
        stop: "spend-cap-reached",
        spend: {
          value: { knownAiCredits: 2_000, complete: false, unknownStages: 2 },
        },
      },
    });
  });

  it.each(["repair-budget-spent", "machinery-budget-spent"] as const)(
    "stops at the exact %s threshold and reports both limits",
    async (stop) => {
      const f = fixture();
      if (stop === "repair-budget-spent") {
        f.pr();
        for (let index = 0; index < 3; index += 1) f.reject();
      } else {
        for (const id of [1, 2, 3])
          await recordRetryStage(f.adapter, f.config, f.stage(id), new Date());
      }
      const invoke = commands(f);
      expect(
        await invoke(["operate", "next-state", "--issue", "9"]),
      ).toMatchObject({
        code: "OK",
        data: { next: null, stop },
      });
      expect(await invoke(["status", "9"])).toMatchObject({
        data: {
          retryBudget: {
            state: "present",
            value: {
              repairRounds: { limit: 3 },
              machineryLaps: { limit: 3 },
            },
          },
        },
      });
    },
  );

  it("gates PR routing by the same issue history and reports unreadable trusted history explicitly", async () => {
    const f = fixture();
    f.pr();
    for (let index = 0; index < 3; index += 1) f.reject();
    const invoke = commands(f);
    expect(await invoke(["operate", "next-state", "--pr", "7"])).toMatchObject({
      data: { next: null, stop: "repair-budget-spent" },
    });
    f.reset();
    f.add(7, "<!-- agent-pipeline:review-verdict:v1\n{}\n-->", "reviewer");
    expect(await invoke(["operate", "next-state", "--pr", "7"])).toMatchObject({
      data: {
        next: null,
        stop: "retry-budget-unreadable",
        retryBudget: { state: "unreadable" },
      },
    });
  });

  it("rejects non-operator resets and records an operator reset with read-back", async () => {
    const f = fixture();
    await recordRetryStage(
      f.adapter,
      f.config,
      f.stage(1, "running"),
      new Date(),
    );
    const invoke = commands(f);
    expect(
      await invoke(["operate", "next-state", "--issue", "9"]),
    ).toMatchObject({
      data: { next: null, stop: "retry-budget-unreadable" },
    });

    await expect(
      invoke(["retry", "reset", "--issue", "9", "--reason", "Fixed"]),
    ).rejects.toMatchObject({ outcome: { code: "UNAUTHORIZED" } });
    f.setActor("human");
    await expect(
      invoke(["retry", "reset", "--issue", "9", "--reason", " "]),
    ).rejects.toMatchObject({ outcome: { code: "INVALID_INPUT" } });
    expect(
      await invoke([
        "retry",
        "reset",
        "--issue",
        "9",
        "--reason",
        "Fixed",
        "--dry-run",
      ]),
    ).toMatchObject({ data: { planned: true } });
    expect(
      await invoke(["retry", "reset", "--issue", "9", "--reason", "Fixed"]),
    ).toMatchObject({ code: "OK", data: { issue: 9 } });
    expect(
      await invoke(["operate", "next-state", "--issue", "9"]),
    ).toMatchObject({
      data: { next: "builder", stop: null },
    });
  });
});

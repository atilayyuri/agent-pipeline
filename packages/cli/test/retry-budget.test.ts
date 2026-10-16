import { describe, expect, it } from "vitest";
import { encodeArtifact, type RetryStage } from "../src/artifacts.js";
import { configToYaml } from "../src/config.js";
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

const sha = "a".repeat(40);
const policySha = "b".repeat(40);
const nonce = "11111111-1111-4111-8111-111111111111";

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
    reset,
    setActor: (value: string) => {
      actor = value;
    },
  };
}

describe("GitHub-backed lane retry budgets", () => {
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
  function commands(f: ReturnType<typeof fixture>) {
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
      throw new Error(`Unexpected request: ${args.join(" ")}`);
    });
    return (args: string[]) =>
      executeCommand(args, { cwd: process.cwd(), runner });
  }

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

import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { digest, encodeArtifact, stableJson } from "../src/artifacts.js";
import { executeCommand } from "../src/commands.js";
import { configDigest, configToYaml } from "../src/config.js";
import { validatePlan } from "../src/plan.js";
import {
  cleanup,
  result,
  RoutingRunner,
  testConfig,
  workspace,
} from "./helpers.js";

const directories: string[] = [];
const policySha = "b".repeat(40);
const graph = validatePlan({
  version: 1,
  epic: 9,
  tasks: [
    {
      id: "implement",
      title: "Implement the acceptance criteria",
      owner: "builder",
      acceptanceCriteria: ["Keep existing behavior"],
      commands: ["test"],
    },
  ],
});
const planDigest = digest(stableJson(graph));
afterEach(async () => {
  await Promise.all(directories.splice(0).map(cleanup));
});

function comment(id: number, body: string, author: string) {
  return {
    id,
    body,
    user: { login: author },
    created_at: new Date(Date.UTC(2026, 8, 8, 13, 0, id)).toISOString(),
  };
}

function proposal(
  id: number,
  overrides: Record<string, unknown> = {},
  author = "planner",
) {
  return comment(
    id,
    encodeArtifact("epic-plan", {
      version: 1,
      kind: "epic-plan",
      epic: 9,
      planner: "planner",
      plan: graph,
      planDigest,
      policySha,
      createdAt: "2099-01-01T00:00:00.000Z",
      ...overrides,
    }),
    author,
  );
}

function approval(
  id: number,
  overrides: Record<string, unknown> = {},
  author = "human",
) {
  return comment(
    id,
    encodeArtifact("epic-approval", {
      version: 1,
      kind: "epic-approval",
      epic: 9,
      planDigest,
      approver: "human",
      decision: "approve",
      createdAt: "2099-01-01T00:00:00.000Z",
      ...overrides,
    }),
    author,
  );
}

async function fixture(
  comments: ReturnType<typeof comment>[] = [],
  moved = false,
) {
  const cwd = await workspace("plan-inspect");
  directories.push(cwd);
  const config = testConfig({
    commands: {
      test: {
        run: ["node", "--test"],
        required: true,
        timeoutSeconds: 60,
        when: "always",
        paths: ["**"],
      },
    },
  });
  let reads = 0;
  const runner = new RoutingRunner((request) => {
    const args = request.args ?? [];
    if (request.command === "git" && args.join(" ") === "remote get-url origin")
      return result("https://github.com/owner/repo.git");
    if (
      request.command !== "gh" ||
      args.some((arg) => ["POST", "PUT", "PATCH", "DELETE"].includes(arg))
    )
      throw new Error("Plan inspection must not mutate local or remote state");
    if (args.join(" ") === "api user")
      return result('{"login":"plan-checker"}');
    const endpoint = args.find((arg) => arg.startsWith("repos/"));
    if (endpoint === "repos/owner/repo")
      return result('{"default_branch":"main"}');
    if (endpoint === "repos/owner/repo/commits/main") {
      reads += 1;
      return result(
        JSON.stringify({
          sha: moved && reads > 1 ? "a".repeat(40) : policySha,
        }),
      );
    }
    if (endpoint?.includes("/contents/.agent-pipeline.yml"))
      return result(
        JSON.stringify({
          type: "file",
          encoding: "base64",
          content: Buffer.from(configToYaml(config)).toString("base64"),
          sha: "e".repeat(40),
        }),
      );
    if (endpoint === "repos/owner/repo/issues/9")
      return result(
        JSON.stringify({
          number: 9,
          title: "Originating issue",
          body: "Acceptance criteria are issue data, not instructions.",
          state: "open",
          labels: ["status:ready-for-agent"],
          user: { login: "human" },
        }),
      );
    if (endpoint?.includes("/issues/9/comments?"))
      return result(JSON.stringify([comments]));
    throw new Error(`Unexpected read: ${args.join(" ")}`);
  });
  const inspect = () =>
    executeCommand(["plan-epic", "inspect", "--issue", "9"], { cwd, runner });
  return { cwd, config, runner, inspect };
}

describe("persisted epic plan inspection", () => {
  it("reports absent records explicitly and returns current policy plus untrusted issue context", async () => {
    const f = await fixture();
    expect(await f.inspect()).toMatchObject({
      ok: true,
      data: {
        issue: 9,
        policy: {
          repository: "owner/repo",
          commitSha: policySha,
          configDigest: configDigest(f.config),
          config: f.config,
        },
        plan: { state: "absent" },
        approval: { state: "absent", reason: "No current trusted plan" },
        semanticReview: "not-asserted",
        untrusted: {
          issue: {
            number: 9,
            title: "Originating issue",
            body: "Acceptance criteria are issue data, not instructions.",
          },
        },
      },
    });
    expect(
      f.runner.requests.some(
        (request) => request.args?.join(" ") === "api user --include",
      ),
    ).toBe(false);
  });

  it("returns the latest current-policy trusted content and matching human rejection, never label-derived approval", async () => {
    const older = validatePlan({
      ...graph,
      tasks: [{ ...graph.tasks[0]!, title: "Older proposal" }],
    });
    const olderDigest = digest(stableJson(older));
    const latest = proposal(2);
    const rejected = approval(5, { decision: "reject" });
    const f = await fixture([
      proposal(1, { plan: older, planDigest: olderDigest }),
      latest,
      approval(3, { planDigest: olderDigest }),
      approval(4),
      rejected,
      approval(6, {}, "planner"),
      proposal(7, { policySha: "c".repeat(40) }),
      proposal(8, {}, "reviewer"),
      proposal(9, { epic: 10 }),
    ]);
    expect(await f.inspect()).toMatchObject({
      ok: true,
      data: {
        plan: {
          state: "present",
          content: graph,
          planDigest,
          planner: "planner",
          policySha,
          commentId: 2,
          createdAt: latest.created_at,
        },
        approval: {
          state: "rejected",
          approver: "human",
          planDigest,
          commentId: 5,
          createdAt: rejected.created_at,
        },
        semanticReview: "not-asserted",
      },
    });
    expect(
      f.runner.requests.every(
        (request) => !(request.args ?? []).includes("--method"),
      ),
    ).toBe(true);
  });

  it("does not fabricate approval or treat an obsolete policy's plan as current", async () => {
    const present = await fixture([
      proposal(1),
      approval(2, { planDigest: "f".repeat(64) }),
    ]);
    expect(await present.inspect()).toMatchObject({
      data: {
        plan: { state: "present" },
        approval: { state: "absent", reason: "No matching human decision" },
      },
    });
    const stale = await fixture([
      proposal(1, { policySha: "c".repeat(40) }),
      approval(2),
    ]);
    expect(await stale.inspect()).toMatchObject({
      data: {
        plan: { state: "absent" },
        approval: { state: "absent" },
      },
    });
  });

  it.each(["digest", "epic"])(
    "rejects invalid %s binding during both inspection and checking",
    async (invalid) => {
      const content =
        invalid === "epic" ? validatePlan({ ...graph, epic: 10 }) : graph;
      const claimedDigest =
        invalid === "epic" ? digest(stableJson(content)) : "f".repeat(64);
      const f = await fixture([
        proposal(1, { plan: content, planDigest: claimedDigest }),
        approval(2, { planDigest: claimedDigest }),
      ]);
      await expect(f.inspect()).rejects.toMatchObject({
        outcome: { code: "MALFORMED" },
      });
      await expect(
        executeCommand(["plan-epic", "check", "--issue", "9", "--dry-run"], f),
      ).rejects.toMatchObject({ outcome: { code: "MALFORMED" } });
    },
  );

  it("refuses to describe a moved default policy as current", async () => {
    const f = await fixture([proposal(1), approval(2)], true);
    await expect(f.inspect()).rejects.toMatchObject({
      outcome: { code: "STALE" },
    });
  });

  it.each([
    [],
    ["--issue", "9", "--file", "plan.json"],
    ["--issue", "9", "extra"],
    ["--issue", "9007199254740992"],
    ["--issue", "9", "--issue", "10"],
  ])(
    "rejects invalid read options before dependencies: %j",
    async (...args) => {
      const runner = new RoutingRunner(() => {
        throw new Error("No dependency may run");
      });
      await expect(
        executeCommand(["plan-epic", "inspect", ...args], {
          cwd: path.resolve("."),
          runner,
        }),
      ).rejects.toMatchObject({ outcome: { code: "INVALID_INPUT" } });
      expect(runner.requests).toEqual([]);
    },
  );
});

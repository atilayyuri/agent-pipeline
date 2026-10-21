import { describe, expect, it } from "vitest";
import {
  claimBearing,
  classifyLane,
  countPhases,
  headline,
  phaseOf,
  summarise,
  type Board,
  type BoardLane,
  type BoardProject,
} from "../src/board.js";
import { commandBoard, type BoardAccess } from "../src/orchestrator.js";
import { GitAdapter } from "../src/git.js";
import { GitHubAdapter, type GitHubComment } from "../src/github.js";
import { encodeArtifact } from "../src/artifacts.js";
import { configDigest } from "../src/config.js";
import { parseArguments } from "../src/args.js";
import { systemClock } from "../src/claims.js";
import { OutcomeError } from "../src/outcome.js";
import { result, RoutingRunner, testConfig } from "./helpers.js";

function lane(overrides: Partial<BoardLane> = {}): BoardLane {
  return {
    number: 1,
    title: "a lane",
    kind: "issue",
    state: "building",
    phase: "in-flight",
    ...overrides,
  };
}

function issueJson(number: number, labels: string[], isPr = false) {
  return {
    number,
    title: `issue ${number}`,
    body: "",
    state: "open",
    user: { login: "someone" },
    labels: labels.map((name) => ({ name })),
    html_url: `https://github.com/owner/repo/issues/${number}`,
    ...(isPr ? { pull_request: {} } : {}),
  };
}

function stubProject(
  repository: string,
  issues: unknown[],
  comments: GitHubComment[] = [],
  config = testConfig(),
): BoardAccess {
  const runner = new RoutingRunner((request) => {
    const joined = (request.args ?? []).join(" ");
    if (joined.includes(`repos/${repository}/issues?state=open`)) {
      return result(JSON.stringify([issues]));
    }
    if (joined.includes("/comments")) {
      return result(
        JSON.stringify([
          comments.map((comment) => ({
            id: comment.id,
            body: comment.body,
            created_at: comment.createdAt,
            user: { login: comment.author },
          })),
        ]),
      );
    }
    return result("", 1, `unexpected: ${joined}`);
  });
  return {
    adapter: new GitHubAdapter(runner, repository, "/tmp"),
    policy: () =>
      Promise.resolve({
        repository,
        refName: "main",
        commitSha: "a".repeat(40),
        config,
        configDigest: configDigest(config),
      }),
  };
}

function context() {
  return {
    cwd: "/tmp",
    clock: systemClock,
    git: new GitAdapter(
      new RoutingRunner(() => result("git@github.com:owner/local.git")),
      "/tmp",
    ),
    environment: { AGENT_PIPELINE_CONFIG_HOME: "/nonexistent" },
  };
}

describe("board classification", () => {
  it("classifies aliases without relaxing the single-label rule", () => {
    const aliases = {
      ready: "ready-for-agent",
      blocked: "parked",
      available: "ready-for-agent",
    } as const;
    expect(phaseOf(classifyLane(["status:ready"], aliases))).toBe("available");
    expect(phaseOf(classifyLane(["status:blocked"], aliases))).toBe(
      "needs-operator",
    );
    for (const labels of [
      ["status:ready", "status:ready-for-agent"],
      ["status:ready", "status:available"],
    ]) {
      expect(classifyLane(labels, aliases).kind).toBe("malformed");
    }
  });

  it("reads a single known status label as its state", () => {
    expect(classifyLane(["status:building", "type:bug"])).toEqual({
      kind: "state",
      state: "building",
    });
  });

  it("treats no status label as outside the pipeline, not as a defect", () => {
    const classification = classifyLane(["type:bug"]);
    expect(classification.kind).toBe("unmanaged");
    expect(phaseOf(classification)).toBe("outside");
  });

  it("reports several status labels as defective without throwing", () => {
    const classification = classifyLane(["status:building", "status:review"]);
    expect(classification.kind).toBe("malformed");
    expect(phaseOf(classification)).toBe("defective");
  });

  it("reports an unrecognised status label as defective", () => {
    expect(classifyLane(["status:sideways"]).kind).toBe("malformed");
  });

  it("routes only ready-for-human and parked to the operator", () => {
    expect(phaseOf(classifyLane(["status:parked"]))).toBe("needs-operator");
    expect(phaseOf(classifyLane(["status:ready-for-human"]))).toBe(
      "needs-operator",
    );
    expect(phaseOf(classifyLane(["status:review"]))).toBe("in-flight");
    expect(phaseOf(classifyLane(["status:ready-for-agent"]))).toBe("available");
    expect(phaseOf(classifyLane(["status:merged"]))).toBe("done");
  });

  it("bounds the claim read to states where a claim could stand", () => {
    expect(claimBearing(classifyLane(["status:building"]))).toBe(true);
    expect(claimBearing(classifyLane(["status:ready-for-agent"]))).toBe(true);
    expect(claimBearing(classifyLane(["status:merged"]))).toBe(false);
    expect(claimBearing(classifyLane(["status:parked"]))).toBe(false);
    expect(claimBearing(classifyLane([]))).toBe(false);
  });

  it("counts phases and totals them across projects", () => {
    const lanes = [
      lane({ number: 1, phase: "needs-operator" }),
      lane({ number: 2, phase: "in-flight" }),
      lane({ number: 3, phase: "in-flight" }),
    ];
    const counts = countPhases(lanes);
    expect(counts["in-flight"]).toBe(2);
    expect(counts["needs-operator"]).toBe(1);
    const project: BoardProject = {
      repository: "owner/repo",
      lanes,
      counts,
    };
    const summary = summarise([project, project], []);
    expect(summary.lanes).toBe(6);
    expect(summary["in-flight"]).toBe(4);
    expect(summary.projects).toBe(2);
  });

  it("leads the headline with unreachable projects", () => {
    const board: Board = {
      projects: [],
      unreachable: [{ repository: "owner/dark", reason: "GITHUB_FAILURE: no" }],
      claimsRead: false,
      summary: summarise([], [{ repository: "owner/dark", reason: "x" }]),
    };
    const line = headline(board);
    expect(line.startsWith("1 unreachable")).toBe(true);
    expect(line).toContain("claims not read");
  });
});

describe("board command", () => {
  it("resolves reviewed aliases for board phases and claim reads", async () => {
    const config = testConfig({
      lifecycle: {
        statusAliases: { ready: "ready-for-agent", blocked: "parked" },
      },
    });
    const access = stubProject(
      "owner/repo",
      [
        issueJson(1, ["status:ready"]),
        issueJson(2, ["status:blocked"]),
        issueJson(3, ["status:ready", "status:ready-for-agent"]),
      ],
      [],
      config,
    );
    let policyReads = 0;
    const readPolicy = access.policy;
    access.policy = () => {
      policyReads += 1;
      return readPolicy();
    };
    const outcome = await commandBoard(
      context(),
      parseArguments(["--project", "owner/repo", "--claims"]),
      () => Promise.resolve(access),
    );
    expect((outcome.data as Board).projects[0]?.lanes).toMatchObject([
      {
        number: 1,
        state: "ready-for-agent",
        phase: "available",
        claim: "none",
      },
      { number: 2, state: "parked", phase: "needs-operator" },
      { number: 3, state: "malformed", phase: "defective" },
    ]);
    expect(policyReads).toBe(1);
  });

  it("reports unreadable alias policy as a defect rather than guessing a state", async () => {
    const access = stubProject("owner/repo", [issueJson(1, ["status:ready"])]);
    access.policy = () =>
      Promise.reject(new OutcomeError("UNAUTHORIZED", "policy denied"));
    const outcome = await commandBoard(
      context(),
      parseArguments(["--project", "owner/repo"]),
      () => Promise.resolve(access),
    );
    expect((outcome.data as Board).projects[0]?.lanes[0]).toMatchObject({
      state: "malformed",
      phase: "defective",
    });
    expect((outcome.data as Board).projects[0]?.lanes[0]?.defect).toContain(
      "UNAUTHORIZED: policy denied",
    );
  });

  it.each([0, 1_600, 2_000])(
    "shows %i known credits with incomplete stage costs",
    async (credits) => {
      const createdAt = new Date().toISOString();
      const comments = [
        { state: "present" as const, value: credits },
        { state: "unreadable" as const, reason: "Accounting unavailable" },
      ].map((aiCredits, index) => ({
        id: index + 1,
        author: "builder",
        createdAt,
        body: [
          encodeArtifact("retry-stage", {
            version: 1,
            kind: "retry-stage",
            issue: 9,
            stageId: `0000000${index}-1111-4111-8111-111111111111`,
            actor: "builder",
            role: "builder",
            status: "completed",
            createdAt,
          }),
          encodeArtifact("stage-usage", {
            version: 1,
            kind: "stage-usage",
            issue: 9,
            stageId: `0000000${index}-1111-4111-8111-111111111111`,
            actor: "builder",
            role: "builder",
            createdAt,
            usage: { source: "runtime", aiCredits },
          }),
        ].join("\n"),
      }));
      const outcome = await commandBoard(
        context(),
        parseArguments(["--project", "owner/repo"]),
        (repository) =>
          Promise.resolve(
            stubProject(
              repository,
              [issueJson(9, ["status:building"])],
              comments,
            ),
          ),
      );
      const board = outcome.data as Board;
      expect(board.projects[0]?.lanes[0]?.spend).toEqual({
        state: "present",
        value: {
          issue: 9,
          knownAiCredits: credits,
          capAiCredits: 2_000,
          unknownStages: 1,
          complete: false,
          budget:
            credits === 2_000
              ? "cap-reached"
              : credits === 0
                ? "incomplete"
                : "warning",
        },
      });
      if (credits > 0) expect(outcome.message).toContain("1 spend warnings");
      else expect(outcome.message).not.toContain("spend warnings");
      expect(board.claimsRead).toBe(false);
    },
  );

  it("preserves bare board visibility when spend policy is unavailable", async () => {
    const access = stubProject("owner/repo", [
      issueJson(9, ["status:building"]),
    ]);
    access.policy = () =>
      Promise.reject(new OutcomeError("NOT_FOUND", "No adapter"));
    const outcome = await commandBoard(
      context(),
      parseArguments(["--project", "owner/repo"]),
      () => Promise.resolve(access),
    );
    const board = outcome.data as Board;
    expect(board.unreachable).toEqual([]);
    expect(board.projects[0]?.lanes[0]).toMatchObject({
      number: 9,
      phase: "in-flight",
      spend: { state: "unreadable" },
    });
  });

  it("keeps an unreachable project out of projects entirely", async () => {
    const outcome = await commandBoard(
      { ...context(), environment: { AGENT_PIPELINE_CONFIG_HOME: "/nope" } },
      parseArguments(["--project", "owner/repo"]),
      () => Promise.reject(new OutcomeError("GITHUB_FAILURE", "gh exploded")),
    );
    expect(outcome.ok).toBe(true);
    const board = outcome.data as Board;
    // The critical invariant: a repository that could not be read is NEVER
    // reported as a repository with nothing in it.
    expect(board.projects).toHaveLength(0);
    expect(board.unreachable).toHaveLength(1);
    expect(board.unreachable[0]!.reason).toContain("GITHUB_FAILURE");
    expect(board.summary.unreachable).toBe(1);
    expect(board.summary.lanes).toBe(0);
    expect(headline(board).startsWith("1 unreachable")).toBe(true);
  });

  it("classifies real lanes and leaves claim unread without --claims", async () => {
    const outcome = await commandBoard(
      context(),
      parseArguments(["--project", "owner/repo"]),
      (repository) =>
        Promise.resolve(
          stubProject(repository, [
            issueJson(1, ["status:parked"]),
            issueJson(2, ["status:building"]),
            issueJson(3, ["type:bug"]),
            issueJson(4, ["status:building", "status:review"]),
            issueJson(5, ["status:review"], true),
          ]),
        ),
    );
    const board = outcome.data as Board;
    expect(board.unreachable).toHaveLength(0);
    const project = board.projects[0]!;
    expect(project.counts["needs-operator"]).toBe(1);
    expect(project.counts["in-flight"]).toBe(2);
    expect(project.counts.outside).toBe(1);
    expect(project.counts.defective).toBe(1);
    // `undefined` is "not read", which is not the same answer as "no claim".
    expect(project.lanes.every((entry) => entry.claim === undefined)).toBe(
      true,
    );
    expect(board.claimsRead).toBe(false);
    expect(project.lanes.find((entry) => entry.number === 5)!.kind).toBe(
      "pull-request",
    );
    expect(project.lanes.find((entry) => entry.number === 4)!.defect).toContain(
      "several status labels",
    );
  });

  it("filters visible lanes by phase but counts the whole population", async () => {
    const outcome = await commandBoard(
      context(),
      parseArguments(["--project", "owner/repo", "--phase", "needs-operator"]),
      (repository) =>
        Promise.resolve(
          stubProject(repository, [
            issueJson(1, ["status:parked"]),
            issueJson(2, ["status:building"]),
          ]),
        ),
    );
    const project = (outcome.data as Board).projects[0]!;
    expect(project.lanes).toHaveLength(1);
    expect(project.lanes[0]!.number).toBe(1);
    // Counts stay over everything, so a filter cannot hide the population.
    expect(project.counts["in-flight"]).toBe(1);
  });

  it("refuses an unknown phase", async () => {
    await expect(
      commandBoard(context(), parseArguments(["--phase", "sideways"]), () =>
        Promise.reject(new Error("never reached")),
      ),
    ).rejects.toThrow(OutcomeError);
  });
});

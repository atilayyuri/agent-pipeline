import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { encodeArtifact } from "../src/artifacts.js";
import { parseArguments } from "../src/args.js";
import { configDigest } from "../src/config.js";
import { GitAdapter } from "../src/git.js";
import { GitHubAdapter } from "../src/github.js";
import type { BoardAccess } from "../src/orchestrator.js";
import { OutcomeError } from "../src/outcome.js";
import {
  breakAbandoned,
  commandSweep,
  sweepStatePath,
  withSweepStateLock,
  type SweepReport,
} from "../src/sweep.js";
import {
  cleanup,
  result,
  RoutingRunner,
  testConfig,
  workspace,
} from "./helpers.js";

const directories: string[] = [];
const policySha = "a".repeat(40);
const laneOne = "11111111-1111-4111-8111-111111111111";
const tokenOne = "33333333-3333-4333-8333-333333333333";
const tokenTwo = "44444444-4444-4444-8444-444444444444";
const now = new Date("2026-08-20T12:00:00.000Z");

afterEach(async () => {
  await Promise.all(directories.splice(0).map(cleanup));
});

function issueJson(number: number, labels: string[]) {
  return {
    number,
    title: `issue ${number}`,
    body: "",
    state: "open",
    user: { login: "someone" },
    labels: labels.map((name) => ({ name })),
    html_url: `https://github.com/owner/repo/issues/${number}`,
  };
}

function claimComment(
  id: number,
  issue: number,
  tokenNonce: string,
  createdAt: string,
  expiresAt: string,
) {
  return {
    id,
    body: encodeArtifact("claim", {
      version: 2 as const,
      kind: "claim" as const,
      action: "acquire" as const,
      issue,
      actor: "builder",
      laneNonce: laneOne,
      tokenNonce,
      createdAt,
      expiresAt,
      policySha,
      configDigest: configDigest(testConfig()),
    }),
    created_at: createdAt,
    user: { login: "builder" },
  };
}

function labeled(label: string, createdAt: string) {
  return { event: "labeled", created_at: createdAt, label: { name: label } };
}

interface Fixture {
  issues: unknown[];
  comments?: Record<number, unknown[]>;
  events?: Record<number, unknown[]>;
}

function project(
  repository: string,
  fixture: Fixture,
  config = testConfig(),
): { access: BoardAccess; runner: RoutingRunner } {
  const runner = new RoutingRunner((request) => {
    const joined = (request.args ?? []).join(" ");
    if (joined.includes(`repos/${repository}/issues?state=open`)) {
      return result(JSON.stringify([fixture.issues]));
    }
    const comments = new RegExp(
      `repos/${repository}/issues/(\\d+)/comments`,
    ).exec(joined)?.[1];
    if (comments !== undefined) {
      return result(
        JSON.stringify([fixture.comments?.[Number(comments)] ?? []]),
      );
    }
    const events = new RegExp(`repos/${repository}/issues/(\\d+)/events`).exec(
      joined,
    )?.[1];
    if (events !== undefined) {
      return result(JSON.stringify([fixture.events?.[Number(events)] ?? []]));
    }
    return result("", 1, `unexpected: ${joined}`);
  });
  return {
    runner,
    access: {
      adapter: new GitHubAdapter(runner, repository, "/tmp"),
      policy: () =>
        Promise.resolve({
          repository,
          refName: "main",
          commitSha: policySha,
          config,
          configDigest: configDigest(config),
        }),
    },
  };
}

async function homes(userConfig?: string) {
  const root = await workspace("sweep");
  directories.push(root);
  const configHome = path.join(root, "config");
  const stateHome = path.join(root, "state");
  if (userConfig !== undefined) {
    await mkdir(configHome, { recursive: true });
    await writeFile(path.join(configHome, "config.yml"), userConfig);
  }
  return {
    AGENT_PIPELINE_CONFIG_HOME: configHome,
    AGENT_PIPELINE_STATE_HOME: stateHome,
  };
}

function context(environment: Record<string, string>, clock: Date = now) {
  return {
    cwd: "/tmp",
    clock: { now: () => clock },
    git: new GitAdapter(
      new RoutingRunner(() => result("git@github.com:owner/repo.git")),
      "/tmp",
    ),
    environment,
  };
}

async function sweep(
  environment: Record<string, string>,
  args: string[],
  resolve: (repository: string) => Promise<BoardAccess>,
  clock: Date = now,
): Promise<SweepReport> {
  const outcome = await commandSweep(
    context(environment, clock),
    parseArguments(args),
    resolve,
  );
  expect(outcome.ok).toBe(true);
  return outcome.data as SweepReport;
}

const lapsedFixture: Fixture = {
  issues: [
    issueJson(1, ["status:building"]),
    issueJson(2, ["status:building"]),
    issueJson(3, ["status:ready-for-agent"]),
  ],
  comments: {
    1: [
      claimComment(
        11,
        1,
        tokenOne,
        "2026-08-20T10:00:00.000Z",
        "2026-08-20T10:15:00.000Z",
      ),
    ],
    2: [
      claimComment(
        12,
        2,
        tokenTwo,
        "2026-08-20T11:55:00.000Z",
        "2026-08-20T12:10:00.000Z",
      ),
    ],
  },
};

describe("stranded-lane sweep", () => {
  it("uses aliased parked labels and their label events without changing the age threshold", async () => {
    const environment = await homes();
    const config = testConfig({
      lifecycle: { statusAliases: { blocked: "parked" } },
    });
    const { access } = project(
      "owner/repo",
      {
        issues: [
          issueJson(1, ["status:blocked"]),
          issueJson(2, ["status:blocked"]),
        ],
        events: {
          1: [labeled("status:blocked", "2026-08-10T12:00:00.000Z")],
          2: [labeled("status:blocked", "2026-08-19T12:00:00.000Z")],
        },
      },
      config,
    );
    const report = await sweep(
      environment,
      ["--project", "owner/repo", "--dry-run"],
      () => Promise.resolve(access),
    );
    expect(report.unreachable).toEqual([]);
    expect(report.stranded).toMatchObject([
      {
        number: 1,
        reason: "parked",
        parkedSince: "2026-08-10T12:00:00.000Z",
        parkedDays: 10,
      },
    ]);
  });

  it("announces a lapsed claim once and stays quiet about live and unclaimed lanes", async () => {
    const environment = await homes();
    const { access, runner } = project("owner/repo", lapsedFixture);
    const resolve = () => Promise.resolve(access);

    const first = await sweep(
      environment,
      ["--project", "owner/repo"],
      resolve,
    );
    expect(first.unreachable).toEqual([]);
    expect(first.swept).toEqual(["owner/repo"]);
    expect(first.stranded).toHaveLength(1);
    expect(first.announcements).toEqual(first.stranded);
    expect(first.stranded[0]).toMatchObject({
      key: `owner/repo#1:lapsed-claim:${tokenOne}`,
      number: 1,
      reason: "lapsed-claim",
      claimant: "builder",
      lapsedAt: "2026-08-20T10:15:00.000Z",
      announcedAt: now.toISOString(),
      new: true,
    });

    const later = new Date("2026-08-20T13:00:00.000Z");
    const second = await sweep(
      environment,
      ["--project", "owner/repo"],
      resolve,
      later,
    );
    // Lane 2's claim has lapsed by now, so only it is news.
    expect(second.announcements.map((lane) => lane.number)).toEqual([2]);
    expect(
      second.stranded.map((lane) => [lane.number, lane.new, lane.announcedAt]),
    ).toEqual([
      [1, false, now.toISOString()],
      [2, true, later.toISOString()],
    ]);

    const third = await sweep(
      environment,
      ["--project", "owner/repo"],
      resolve,
      later,
    );
    expect(third.announcements).toEqual([]);
    expect(third.stranded).toHaveLength(2);

    // Reporting only: every GitHub call is a read.
    for (const request of runner.requests) {
      expect(request.args?.[0]).toBe("api");
      expect(request.args).not.toContain("--method");
      expect(request.args).not.toContain("-X");
      expect(request.args).not.toContain("-f");
      expect(request.args).not.toContain("--input");
    }
    const file = sweepStatePath(environment);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
  });

  it("reports parked lanes past the threshold and parked lanes of unknown age", async () => {
    const environment = await homes(
      "schemaVersion: 1\norchestrator: operator\nprojects:\n  - repository: owner/repo\n    initiative: alpha\nsweep:\n  parkedAfterDays: 3\n",
    );
    const { access } = project("owner/repo", {
      issues: [
        issueJson(4, ["status:parked"]),
        issueJson(5, ["status:parked"]),
        issueJson(6, ["status:parked"]),
        issueJson(7, ["status:ready-for-human"]),
      ],
      events: {
        4: [
          labeled("status:parked", "2026-08-01T00:00:00.000Z"),
          {
            event: "unlabeled",
            created_at: "2026-08-02T00:00:00.000Z",
            label: { name: "status:parked" },
          },
          labeled("status:parked", "2026-08-16T12:00:00.000Z"),
        ],
        5: [labeled("status:parked", "2026-08-19T00:00:00.000Z")],
        6: [{ event: "closed", created_at: "2026-08-01T00:00:00.000Z" }],
      },
    });
    const report = await sweep(environment, [], () => Promise.resolve(access));
    expect(report.parkedAfterDays).toBe(3);
    expect(report.stranded).toEqual([
      expect.objectContaining({
        key: "owner/repo#4:parked:2026-08-16T12:00:00.000Z",
        initiative: "alpha",
        reason: "parked",
        parkedSince: "2026-08-16T12:00:00.000Z",
        parkedDays: 4,
      }),
      expect.objectContaining({ key: "owner/repo#6:parked:unknown" }),
    ]);
    expect(report.stranded[1]).not.toHaveProperty("parkedSince");

    const strict = await sweep(
      environment,
      ["--parked-days", "1", "--dry-run"],
      () => Promise.resolve(access),
    );
    expect(strict.parkedAfterDays).toBe(1);
    expect(strict.announcements.map((lane) => lane.number)).toEqual([5]);
  });

  it("reports an unreadable project and keeps its earlier announcements", async () => {
    const environment = await homes(
      "schemaVersion: 1\norchestrator: operator\nprojects:\n  - repository: owner/repo\n  - repository: owner/other\n",
    );
    const { access } = project("owner/repo", lapsedFixture);
    const other = project("owner/other", lapsedFixture).access;
    await sweep(environment, [], (repository) =>
      Promise.resolve(repository === "owner/repo" ? access : other),
    );

    const report = await sweep(environment, [], (repository) =>
      repository === "owner/repo"
        ? Promise.resolve(access)
        : Promise.reject(new OutcomeError("GITHUB_FAILURE", "gh exploded")),
    );
    expect(report.swept).toEqual(["owner/repo"]);
    expect(report.unreachable).toEqual([
      { repository: "owner/other", reason: "GITHUB_FAILURE: gh exploded" },
    ]);
    expect(report.stranded.map((lane) => lane.repository)).toEqual([
      "owner/repo",
    ]);
    const state = JSON.parse(
      await readFile(sweepStatePath(environment), "utf8"),
    ) as { announced: Record<string, unknown> };
    expect(Object.keys(state.announced).sort()).toEqual([
      `owner/other#1:lapsed-claim:${tokenOne}`,
      `owner/repo#1:lapsed-claim:${tokenOne}`,
    ]);

    // Recovery repeats nothing it already announced.
    const recovered = await sweep(environment, [], (repository) =>
      Promise.resolve(repository === "owner/repo" ? access : other),
    );
    expect(recovered.announcements).toEqual([]);
  });

  it("forgets a stranding once the lane recovers, so a later stranding is new", async () => {
    const environment = await homes();
    const stranded = project("owner/repo", lapsedFixture).access;
    const healthy = project("owner/repo", { issues: [] }).access;
    await sweep(environment, ["--project", "owner/repo"], () =>
      Promise.resolve(stranded),
    );
    await sweep(environment, ["--project", "owner/repo"], () =>
      Promise.resolve(healthy),
    );
    const state = JSON.parse(
      await readFile(sweepStatePath(environment), "utf8"),
    ) as { announced: Record<string, unknown> };
    expect(state.announced).toEqual({});
  });

  it("does not record announcements on a dry run", async () => {
    const environment = await homes();
    const { access } = project("owner/repo", lapsedFixture);
    const report = await sweep(
      environment,
      ["--project", "owner/repo", "--dry-run"],
      () => Promise.resolve(access),
    );
    expect(report.dryRun).toBe(true);
    expect(report.announcements).toHaveLength(1);
    await expect(stat(sweepStatePath(environment))).rejects.toThrow();
  });

  it("refuses a corrupt state file and an out-of-range threshold", async () => {
    const environment = await homes();
    const { access } = project("owner/repo", lapsedFixture);
    await mkdir(environment.AGENT_PIPELINE_STATE_HOME, { recursive: true });
    await writeFile(sweepStatePath(environment), "{not json");
    await expect(
      commandSweep(
        context(environment),
        parseArguments(["--project", "owner/repo"]),
        () => Promise.resolve(access),
      ),
    ).rejects.toMatchObject({ outcome: { code: "MALFORMED" } });
    await expect(
      commandSweep(
        context(environment),
        parseArguments(["--parked-days", "366"]),
        () => Promise.resolve(access),
      ),
    ).rejects.toMatchObject({ outcome: { code: "INVALID_INPUT" } });
  });

  it("resolves the state file from the state home", () => {
    expect(sweepStatePath({ AGENT_PIPELINE_STATE_HOME: "/s" })).toBe(
      "/s/sweep.json",
    );
    expect(sweepStatePath({ XDG_STATE_HOME: "/x" })).toBe(
      "/x/agent-pipeline/sweep.json",
    );
    expect(sweepStatePath({ AGENT_PIPELINE_STATE_HOME: "" })).toBe(
      path.join(homedir(), ".local", "state", "agent-pipeline", "sweep.json"),
    );
  });

  it("announces a stranding once when two sweeps run at the same time", async () => {
    const environment = await homes();
    const { access } = project("owner/repo", lapsedFixture);
    const resolve = () => Promise.resolve(access);

    const reports = await Promise.all([
      sweep(environment, ["--project", "owner/repo"], resolve),
      sweep(environment, ["--project", "owner/repo"], resolve),
    ]);

    expect(
      reports.flatMap((report) => report.announcements.map((lane) => lane.key)),
    ).toEqual([`owner/repo#1:lapsed-claim:${tokenOne}`]);
    const state = JSON.parse(
      await readFile(sweepStatePath(environment), "utf8"),
    ) as { announced: Record<string, unknown> };
    expect(Object.keys(state.announced)).toEqual([
      `owner/repo#1:lapsed-claim:${tokenOne}`,
    ]);
    expect(
      (await readdir(environment.AGENT_PIPELINE_STATE_HOME)).sort(),
    ).toEqual(["sweep.json"]);
  });

  it("breaks a sweep state lock whose owner no longer exists", async () => {
    const environment = await homes();
    const file = sweepStatePath(environment);
    await mkdir(path.dirname(file), { recursive: true });
    const exited = spawnSync(process.execPath, ["-e", ""]).pid;
    await writeFile(
      `${file}.lock`,
      JSON.stringify({
        pid: exited,
        token: "55555555-5555-4555-8555-555555555555",
      }),
    );

    await expect(
      withSweepStateLock(file, () => Promise.resolve("ran"), { waitMs: 0 }),
    ).resolves.toBe("ran");
    await expect(stat(`${file}.lock`)).rejects.toThrow();
  });

  it("lets only one of several sweeps break an abandoned lock", async () => {
    const environment = await homes();
    const file = sweepStatePath(environment);
    await mkdir(path.dirname(file), { recursive: true });
    const exited = spawnSync(process.execPath, ["-e", ""]).pid;
    let active = 0;
    let most = 0;
    const work = async () => {
      active += 1;
      most = Math.max(most, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
    };
    for (let round = 0; round < 20; round += 1) {
      await writeFile(
        `${file}.lock`,
        JSON.stringify({
          pid: exited,
          token: "55555555-5555-4555-8555-555555555555",
        }),
      );
      await Promise.all(
        Array.from({ length: 4 }, () =>
          withSweepStateLock(file, work, { pollMs: 1 }),
        ),
      );
    }

    expect(most).toBe(1);
    expect(await readdir(path.dirname(file))).toEqual([]);
  });

  it("does not break a lock that replaced the abandoned one", async () => {
    const environment = await homes();
    const file = sweepStatePath(environment);
    await mkdir(path.dirname(file), { recursive: true });
    const exited = spawnSync(process.execPath, ["-e", ""]).pid;
    const live = JSON.stringify({
      pid: process.pid,
      token: "66666666-6666-4666-8666-666666666666",
    });
    await writeFile(`${file}.lock`, live);
    const claim = `${file}.claim`;
    await writeFile(
      claim,
      JSON.stringify({
        pid: process.pid,
        token: "88888888-8888-4888-8888-888888888888",
      }),
    );

    await expect(
      breakAbandoned(
        `${file}.lock`,
        JSON.stringify({
          pid: exited,
          token: "55555555-5555-4555-8555-555555555555",
        }),
        claim,
      ),
    ).resolves.toBe(false);
    expect(await readFile(`${file}.lock`, "utf8")).toBe(live);
    expect((await readdir(path.dirname(file))).sort()).toEqual([
      "sweep.json.claim",
      "sweep.json.lock",
    ]);
  });

  it("breaks a breaker left by a process that exited mid-break", async () => {
    const environment = await homes();
    const file = sweepStatePath(environment);
    await mkdir(path.dirname(file), { recursive: true });
    const exited = spawnSync(process.execPath, ["-e", ""]).pid;
    const abandonedLock = JSON.stringify({
      pid: exited,
      token: "55555555-5555-4555-8555-555555555555",
    });
    const name = createHash("sha256")
      .update(abandonedLock)
      .digest("hex")
      .slice(0, 16);
    await writeFile(`${file}.lock`, abandonedLock);
    await writeFile(
      `${file}.lock.${name}.break`,
      JSON.stringify({
        pid: exited,
        token: "77777777-7777-4777-8777-777777777777",
      }),
    );

    await expect(
      withSweepStateLock(file, () => Promise.resolve("ran"), { waitMs: 0 }),
    ).resolves.toBe("ran");
    expect(await readdir(path.dirname(file))).toEqual([]);
  });

  it("reports the findings without recording them when the lock stays held", async () => {
    const environment = await homes();
    const { access } = project("owner/repo", lapsedFixture);
    const file = sweepStatePath(environment);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(
      `${file}.lock`,
      JSON.stringify({
        pid: process.pid,
        token: "66666666-6666-4666-8666-666666666666",
      }),
    );

    await expect(
      commandSweep(
        context(environment, now),
        parseArguments(["--project", "owner/repo"]),
        () => Promise.resolve(access),
        { waitMs: 20, pollMs: 5 },
      ),
    ).rejects.toMatchObject({
      outcome: {
        code: "CONFLICT",
        data: {
          report: {
            dryRun: true,
            announcements: [{ key: `owner/repo#1:lapsed-claim:${tokenOne}` }],
          },
        },
      },
    });
    await expect(stat(file)).rejects.toThrow();
  });

  it("waits for a live sweep state lock and then reports the conflict", async () => {
    const environment = await homes();
    const file = sweepStatePath(environment);
    await mkdir(path.dirname(file), { recursive: true });
    const held = JSON.stringify({
      pid: process.pid,
      token: "66666666-6666-4666-8666-666666666666",
    });
    await writeFile(`${file}.lock`, held);
    let ran = false;

    await expect(
      withSweepStateLock(
        file,
        () => {
          ran = true;
          return Promise.resolve();
        },
        { waitMs: 100, pollMs: 10 },
      ),
    ).rejects.toMatchObject({
      outcome: { code: "CONFLICT", retryable: true },
    });
    expect(ran).toBe(false);
    expect(await readFile(`${file}.lock`, "utf8")).toBe(held);
  });
});

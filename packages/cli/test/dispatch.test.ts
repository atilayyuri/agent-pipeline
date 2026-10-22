import { chmod, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { decodeArtifact, encodeArtifact } from "../src/artifacts.js";
import { configToYaml } from "../src/config.js";
import { dispatchCommand } from "../src/dispatch.js";
import { OutcomeError } from "../src/outcome.js";
import type { ProcessRequest } from "../src/process.js";
import { NodeProcessRunner } from "../src/process.js";
import * as scheduler from "../src/scheduler.js";
import type { PreparedReading } from "../src/required-reading.js";
import type { RuntimeWorkerRequest } from "../src/runtime.js";
import {
  parseUserConfigText,
  type CredentialRole,
} from "../src/user-config.js";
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
const nonce = "11111111-1111-4111-8111-111111111111";
const roles: CredentialRole[] = [
  "triager",
  "planner",
  "plan-checker",
  "builder",
  "reviewer",
  "ci-healer",
  "shipper",
  "deployer",
  "releaser",
  "operator",
];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(directories.splice(0).map(cleanup));
});

async function fixture(bindings: CredentialRole[] = roles) {
  const root = await workspace("dispatch");
  directories.push(root);
  const repo = path.join(root, "repo");
  const home = path.join(root, "home");
  const configHome = path.join(home, "pipeline");
  await Promise.all([
    mkdir(path.join(repo, ".git"), { recursive: true }),
    mkdir(configHome, { recursive: true }),
  ]);
  const environment: Record<string, string | undefined> = {
    HOME: home,
    PATH: process.env.PATH,
    AGENT_PIPELINE_CONFIG_HOME: configHome,
    GH_TOKEN: "ambient-human-secret-fixture",
    GITHUB_TOKEN: "ambient-human-other-secret-fixture",
    ANTHROPIC_API_KEY: "model-service-secret-fixture",
  };
  const credentials = Object.fromEntries(
    bindings.map((role) => {
      const tokenEnv = `ROLE_${role.replaceAll("-", "_").toUpperCase()}_TOKEN`;
      environment[tokenEnv] = `opaque-${role}-credential-fixture`;
      return [role, { actor: role === "operator" ? "human" : role, tokenEnv }];
    }),
  );
  const configFile = path.join(configHome, "config.yml");
  await writeFile(
    configFile,
    JSON.stringify({ schemaVersion: 1, orchestrator: "human", credentials }),
  );
  const cliPath = path.join(root, "agent-pipeline");
  await writeFile(cliPath, "#!/bin/sh\nexit 0\n");
  await chmod(cliPath, 0o755);
  const basicGit = async (request: ProcessRequest) => {
    const args = request.args ?? [];
    if (args.includes("remote"))
      return result("https://github.com/owner/repo.git\n");
    if (args.includes("--git-common-dir"))
      return result(path.join(repo, ".git"));
    if (args.includes("--show-toplevel")) return result(request.cwd ?? repo);
    if (args.includes("HEAD")) return result(baseSha);
    if (args.includes("--show-current")) return result("feature");
    if (args.includes("worktree") && args.includes("add")) {
      const separator = args.indexOf("--");
      await mkdir(args[separator + 1]!, { recursive: true });
      return result();
    }
    return result();
  };
  const identity = (request: ProcessRequest) => {
    const role = bindings.find(
      (role) =>
        request.env?.GH_TOKEN === environment[credentials[role]!.tokenEnv],
    );
    return result(
      JSON.stringify({
        login: role === "operator" ? "human" : (role ?? "ambient"),
        id: 12345,
      }),
    );
  };
  const build = encodeArtifact("build-record", {
    version: 1,
    kind: "build-record",
    issue: 9,
    sha: headSha,
    claimant: "builder",
    builder: "builder",
    policySha: baseSha,
    configDigest: "f".repeat(64),
    evidenceDigest: "f".repeat(64),
    laneNonce: nonce,
    claimTokenNonce: randomUUID(),
    createdAt: new Date().toISOString(),
  });
  const stageComments = new Map<
    number,
    Array<{
      id: number;
      body: string;
      created_at: string;
      user: { login: string };
    }>
  >();
  let commentSequence = 0;
  const github = (request: ProcessRequest) => {
    const args = request.args ?? [];
    if (args.join(" ") === "api user") return identity(request);
    if (args.join(" ") === "api --include user")
      return result(
        `HTTP/2.0 200 OK\nContent-Type: application/json\n\n${identity(request).stdout}`,
      );
    const endpoint =
      args.find((argument) => argument.startsWith("repos/")) ?? "";
    if (endpoint === "repos/owner/repo")
      return result(JSON.stringify({ default_branch: "main" }));
    if (endpoint === "repos/owner/repo/commits/main")
      return result(JSON.stringify({ sha: baseSha }));
    if (endpoint.includes("/contents/.agent-pipeline.yml"))
      return result(
        JSON.stringify({
          type: "file",
          encoding: "base64",
          content: Buffer.from(configToYaml(testConfig())).toString("base64"),
          sha: "e".repeat(40),
        }),
      );
    const byId = /\/issues\/comments\/(\d+)$/.exec(endpoint);
    if (byId !== null) {
      const comment = [...stageComments.values()]
        .flat()
        .find((entry) => entry.id === Number(byId[1]));
      if (comment === undefined) throw new Error("Missing fixture comment");
      if (args.includes("PATCH"))
        comment.body = (JSON.parse(request.input!) as { body: string }).body;
      return result(JSON.stringify(comment));
    }
    const onIssue = /\/issues\/(\d+)\/comments/.exec(endpoint);
    if (onIssue !== null) {
      const number = Number(onIssue[1]);
      const comments = stageComments.get(number) ?? [];
      if (args.includes("POST")) {
        const comment = {
          id: ++commentSequence,
          body: (JSON.parse(request.input!) as { body: string }).body,
          created_at: new Date().toISOString(),
          user: JSON.parse(identity(request).stdout) as { login: string },
        };
        comments.push(comment);
        stageComments.set(number, comments);
        return result(JSON.stringify(comment));
      }
      return result(JSON.stringify([comments]));
    }
    if (endpoint.includes("/pulls?")) return result("[[]]");
    if (endpoint === "repos/owner/repo/pulls/7")
      return result(
        JSON.stringify({
          number: 7,
          title: "Closed PR",
          body: build,
          state: "closed",
          user: { login: "builder" },
          labels: [],
          draft: false,
          auto_merge: null,
          changed_files: 1,
          additions: 1,
          deletions: 0,
          head: { sha: headSha, ref: "feature" },
          base: { sha: baseSha, ref: "main" },
        }),
      );
    if (/\/issues\/\d+$/.test(endpoint))
      return result(
        JSON.stringify({
          number: Number(endpoint.split("/").at(-1)),
          title: "Fixture issue",
          body: "Acceptance criteria",
          state: "open",
          labels: [{ name: "status:needs-triage" }],
        }),
      );
    throw new Error(`Unexpected GitHub fixture request: ${args.join(" ")}`);
  };
  const invoke = (
    args: string[],
    runner: RoutingRunner,
    signal?: AbortSignal,
  ) =>
    dispatchCommand(args, {
      cwd: repo,
      runner,
      environment,
      cliPath,
      ...(signal === undefined ? {} : { signal }),
    });
  return {
    root,
    repo,
    home,
    configFile,
    environment,
    basicGit,
    identity,
    github,
    invoke,
  };
}

describe("credential-aware command dispatch", () => {
  it("retries the first two network failures inside a verb and reports its attempts", async () => {
    const f = await fixture();
    let issueCalls = 0;
    const runner = new RoutingRunner(async (request) => {
      if (request.command === "git") return await f.basicGit(request);
      if (request.args?.join(" ") === "api repos/owner/repo/issues/9") {
        issueCalls += 1;
        if (issueCalls <= 2) return result("", 1, "TLS handshake timeout");
      }
      return f.github(request);
    });
    const outcome = await f.invoke(
      ["triage", "inspect", "--issue", "9"],
      runner,
    );
    expect(outcome).toMatchObject({
      ok: true,
      code: "OK",
      retries: {
        count: 2,
        attempts: [
          {
            operation: "GitHub read",
            attempt: 2,
            delayMs: 250,
            code: "TRANSIENT",
          },
          {
            operation: "GitHub read",
            attempt: 3,
            delayMs: 500,
            code: "TRANSIENT",
          },
        ],
      },
    });
    expect(issueCalls).toBe(3);
    expect(JSON.stringify(outcome.retries)).not.toContain(
      f.environment.ROLE_TRIAGER_TOKEN,
    );
  });

  it("does not retry a rejected request even when its diagnostic mentions a timeout", async () => {
    const f = await fixture();
    let issueCalls = 0;
    const runner = new RoutingRunner(async (request) => {
      if (request.command === "git") return await f.basicGit(request);
      if (request.args?.join(" ") === "api repos/owner/repo/issues/9") {
        issueCalls += 1;
        return result("", 1, "HTTP 401: bad credentials; timeout information");
      }
      return f.github(request);
    });
    await expect(
      f.invoke(["triage", "inspect", "--issue", "9"], runner),
    ).rejects.toMatchObject({
      outcome: { code: "UNAUTHORIZED", retries: { count: 0, attempts: [] } },
    });
    expect(issueCalls).toBe(1);
  });

  it("prepares reviewer reading from base policy and fetches external files with the existing operator credential", async () => {
    const f = await fixture();
    const stage = path.join(f.root, "reading-stage");
    await mkdir(stage);
    const config = testConfig({
      readFirst: ["AGENTS.md"],
      externalSpecifications: [
        { repository: "owner/spec", ref: "main", paths: ["docs/STATUS.md"] },
      ],
    });
    const content = (text: string) =>
      result(
        JSON.stringify({
          type: "file",
          encoding: "base64",
          content: Buffer.from(text).toString("base64"),
          sha: "e".repeat(40),
        }),
      );
    const runner = new RoutingRunner(async (request) => {
      if (request.command === "git") return await f.basicGit(request);
      const endpoint = request.args?.at(-1) ?? "";
      if (
        endpoint ===
        `repos/owner/repo/contents/.agent-pipeline.yml?ref=${baseSha}`
      ) {
        expect(request.env?.GH_TOKEN).toBe(f.environment.ROLE_REVIEWER_TOKEN);
        return content(configToYaml(config));
      }
      if (endpoint === `repos/owner/repo/contents/AGENTS.md?ref=${baseSha}`)
        return content("Base rules");
      if (endpoint.startsWith("repos/owner/spec/")) {
        expect(request.env?.GH_TOKEN).toBe(f.environment.ROLE_OPERATOR_TOKEN);
        expect(request.githubRepository).toBe("owner/spec");
        if (endpoint.endsWith("/commits/main"))
          return result(JSON.stringify({ sha: headSha }));
        if (
          endpoint === `repos/owner/spec/contents/docs/STATUS.md?ref=${headSha}`
        )
          return content("Specification");
        throw new Error(`Unexpected external operation ${endpoint}`);
      }
      return f.github(request);
    });
    let reading: PreparedReading | undefined;
    vi.spyOn(scheduler, "runAgentStage").mockImplementation(
      async (_options, dependencies) => {
        const request: RuntimeWorkerRequest = {
          runtime: "claude",
          role: "reviewer",
          issue: 9,
          pr: 7,
          headSha,
          cwd: f.repo,
          stageDirectory: stage,
          laneNonce: nonce,
          timeoutMs: 5_000,
        };
        await dependencies.workerConfig!(request);
        reading = await dependencies.prepareReading!(request);
        throw new OutcomeError(
          "BLOCKED",
          "Fixture stopped after required reading",
        );
      },
    );
    try {
      await expect(
        f.invoke(["agent", "run", "--role", "reviewer", "--pr", "7"], runner),
      ).rejects.toMatchObject({
        outcome: {
          code: "BLOCKED",
          message: "Fixture stopped after required reading",
        },
      });
      expect(reading?.readingList.sources).toMatchObject([
        { kind: "repository", repository: "owner/repo", commitSha: baseSha },
        { kind: "external", repository: "owner/spec", commitSha: headSha },
      ]);
      expect(
        runner.requests.some((request) =>
          request.args?.includes(
            `repos/owner/repo/contents/.agent-pipeline.yml?ref=${headSha}`,
          ),
        ),
      ).toBe(false);
      expect(
        runner.requests.some((request) => request.args?.includes("POST")),
      ).toBe(false);
      expect(
        runner.requests.filter((request) =>
          request.args?.includes(
            `repos/owner/repo/contents/.agent-pipeline.yml?ref=${baseSha}`,
          ),
        ),
      ).toHaveLength(1);
    } finally {
      await chmod(path.join(stage, "reading"), 0o700);
    }
  });

  it.each([
    { role: "builder", repair: false },
    { role: "builder", repair: true },
    { role: "reviewer", repair: true },
  ] as const)(
    "sizes $role worker waits and reading from trusted policy (PR: $repair)",
    async ({ role, repair }) => {
      const f = await fixture();
      const liveSha = "c".repeat(40);
      const policySha = role === "builder" ? liveSha : baseSha;
      const stage = path.join(f.root, "stage");
      await mkdir(stage);
      const config = testConfig({
        readFirst: ["AGENTS.md"],
        commands: {
          validate: {
            run: ["pnpm", "validate"],
            timeoutSeconds: 1_200,
            required: true,
            when: "always",
            paths: ["**"],
          },
        },
        worktreeSetup: {
          run: ["pnpm", "install"],
          paths: ["package.json"],
          timeoutSeconds: 1_500,
        },
      });
      const recordedConfig = testConfig({
        readFirst: ["OLD.md"],
        commands: {
          validate: {
            run: ["pnpm", "validate"],
            timeoutSeconds: 700,
            required: true,
            when: "always",
            paths: ["**"],
          },
        },
        worktreeSetup: {
          run: ["pnpm", "install"],
          paths: ["package.json"],
          timeoutSeconds: 800,
        },
      });
      const content = (text: string) =>
        result(
          JSON.stringify({
            type: "file",
            encoding: "base64",
            content: Buffer.from(text).toString("base64"),
            sha: "e".repeat(40),
          }),
        );
      await writeFile(
        path.join(f.repo, ".agent-pipeline.yml"),
        "untrusted: true\n",
      );
      const runner = new RoutingRunner(async (request) => {
        if (request.command === "git") return await f.basicGit(request);
        const endpoint = request.args?.at(-1) ?? "";
        if (endpoint === "repos/owner/repo/commits/main")
          return result(JSON.stringify({ sha: liveSha }));
        if (
          endpoint ===
            `repos/owner/repo/contents/.agent-pipeline.yml?ref=${liveSha}` ||
          endpoint ===
            `repos/owner/repo/contents/.agent-pipeline.yml?ref=${baseSha}`
        ) {
          expect(request.env?.GH_TOKEN).toBe(
            f.environment[`ROLE_${role.toUpperCase()}_TOKEN`],
          );
          return content(
            configToYaml(endpoint.endsWith(liveSha) ? config : recordedConfig),
          );
        }
        if (
          endpoint ===
          `repos/owner/repo/contents/${role === "builder" ? "AGENTS.md" : "OLD.md"}?ref=${policySha}`
        )
          return content("Trusted reading");
        return f.github(request);
      });
      vi.spyOn(scheduler, "runAgentStage").mockImplementation(
        async (_options, dependencies) => {
          const request: RuntimeWorkerRequest = {
            runtime: "copilot",
            role,
            issue: 9,
            ...(repair ? { pr: 7, headSha } : {}),
            cwd: f.repo,
            stageDirectory: stage,
            laneNonce: nonce,
            timeoutMs: 1_800_000,
          };
          const trusted = await dependencies.workerConfig!(request);
          expect(trusted.commands.validate?.timeoutSeconds).toBe(
            role === "builder" ? 1_200 : 700,
          );
          expect(trusted.worktreeSetup?.timeoutSeconds).toBe(
            role === "builder" ? 1_500 : 800,
          );
          const reading = await dependencies.prepareReading!(request);
          expect(reading?.readingList.sources).toMatchObject([
            {
              kind: "repository",
              repository: "owner/repo",
              commitSha: policySha,
              files: [{ path: role === "builder" ? "AGENTS.md" : "OLD.md" }],
            },
          ]);
          throw new OutcomeError(
            "BLOCKED",
            "Fixture inspected worker timeouts",
          );
        },
      );
      try {
        await expect(
          f.invoke(
            [
              "agent",
              "run",
              "--role",
              role,
              ...(repair ? ["--pr", "7"] : ["--issue", "9"]),
            ],
            runner,
          ),
        ).rejects.toMatchObject({
          outcome: {
            code: "BLOCKED",
            message: "Fixture inspected worker timeouts",
          },
        });
      } finally {
        await chmod(path.join(stage, "reading"), 0o700);
      }
      expect(
        runner.requests.filter((request) =>
          request.args?.includes(
            `repos/owner/repo/contents/.agent-pipeline.yml?ref=${policySha}`,
          ),
        ),
      ).toHaveLength(1);
      expect(
        runner.requests.some((request) =>
          request.args?.includes(
            `repos/owner/repo/contents/.agent-pipeline.yml?ref=${role === "builder" ? baseSha : liveSha}`,
          ),
        ),
      ).toBe(false);
      expect(
        runner.requests.some((request) =>
          request.args?.includes(
            `repos/owner/repo/contents/.agent-pipeline.yml?ref=${headSha}`,
          ),
        ),
      ).toBe(false);
    },
  );

  it("refuses repair builder policy when the PR no longer targets the live default branch", async () => {
    const f = await fixture();
    const runner = new RoutingRunner(async (request) => {
      if (request.command === "git") return await f.basicGit(request);
      if (request.args?.at(-1) === "repos/owner/repo/pulls/7") {
        const pull = JSON.parse(f.github(request).stdout) as {
          base: { ref: string };
        };
        pull.base.ref = "old-main";
        return result(JSON.stringify(pull));
      }
      return f.github(request);
    });
    vi.spyOn(scheduler, "runAgentStage").mockImplementation(
      async (_options, dependencies) => {
        await dependencies.workerConfig!({
          runtime: "copilot",
          role: "builder",
          issue: 9,
          pr: 7,
          headSha,
          cwd: f.repo,
          stageDirectory: path.join(f.root, "stage"),
          laneNonce: nonce,
          timeoutMs: 1_800_000,
        });
        throw new Error("Unexpected worker configuration");
      },
    );
    await expect(
      f.invoke(["agent", "run", "--role", "builder", "--pr", "7"], runner),
    ).rejects.toMatchObject({
      outcome: {
        code: "MOVED",
        message: "Pull request does not target the live default branch",
        data: { expected: "main", actual: "old-main" },
      },
    });
  });

  it("refuses a shared profile when trusted policy is strict even if local policy opts in", async () => {
    const f = await fixture();
    await writeFile(
      f.configFile,
      JSON.stringify({
        schemaVersion: 1,
        orchestrator: "human",
        projects: [{ repository: "owner/repo", authProfile: "shared" }],
        authProfiles: {
          shared: {
            mode: "shared-login",
            source: "token-env",
            actor: "builder",
            tokenEnv: "ROLE_BUILDER_TOKEN",
          },
        },
      }),
    );
    await writeFile(
      path.join(f.repo, ".agent-pipeline.yml"),
      configToYaml(testConfig({ authentication: { mode: "shared-login" } })),
    );
    const runner = new RoutingRunner((request) =>
      request.command === "git" ? f.basicGit(request) : f.github(request),
    );
    await expect(
      f.invoke(["review", "scope", "--pr", "7"], runner),
    ).rejects.toMatchObject({
      outcome: {
        code: "UNAUTHORIZED",
        message:
          "Trusted repository policy does not permit shared-login authentication",
      },
    });
    expect(
      runner.requests.some(
        (request) =>
          request.command === "claude" || request.args?.includes("POST"),
      ),
    ).toBe(false);
  });

  it.each(["gh-login", "token-env", "strict"] as const)(
    "approves triage with the human credential independently of the %s project profile",
    async (source) => {
      const f = await fixture();
      await writeFile(
        f.configFile,
        JSON.stringify({
          schemaVersion: 1,
          orchestrator: "human",
          credentials: {
            operator: { actor: "human", tokenEnv: "ROLE_OPERATOR_TOKEN" },
          },
          projects: [{ repository: "owner/repo", authProfile: "project" }],
          authProfiles: {
            project:
              source === "strict"
                ? {
                    mode: "strict",
                    credentials: {
                      operator: {
                        actor: "builder",
                        tokenEnv: "ROLE_BUILDER_TOKEN",
                      },
                    },
                  }
                : {
                    mode: "shared-login",
                    actor: "builder",
                    source,
                    ...(source === "token-env"
                      ? { tokenEnv: "ROLE_BUILDER_TOKEN" }
                      : {}),
                  },
          },
        }),
      );
      let labels = ["type:bug", "status:ready-for-human"];
      const runner = new RoutingRunner(async (request) => {
        if (request.command === "git") return await f.basicGit(request);
        const args = request.args ?? [];
        if (args.includes("repos/owner/repo/issues/9/labels")) {
          expect(args).toContain("PUT");
          expect(JSON.parse(request.input!)).toEqual({
            labels: ["type:bug", "status:ready-for-agent"],
          });
          labels = ["type:bug", "status:ready-for-agent"];
          return result(JSON.stringify(labels));
        }
        if (args.includes("repos/owner/repo/issues/9")) {
          return result(
            JSON.stringify({
              number: 9,
              title: "Fixture issue",
              body: "Acceptance criteria",
              state: "open",
              labels: labels.map((name) => ({ name })),
            }),
          );
        }
        if (args.some((arg) => arg.includes("/contents/.agent-pipeline.yml"))) {
          return result(
            JSON.stringify({
              type: "file",
              encoding: "base64",
              content: Buffer.from(
                configToYaml(
                  testConfig({
                    authentication: {
                      mode: source === "strict" ? "strict" : "shared-login",
                    },
                  }),
                ),
              ).toString("base64"),
              sha: "e".repeat(40),
            }),
          );
        }
        return f.github(request);
      });
      expect(
        await f.invoke(
          ["triage", "approve", "--issue", "9", "--state", "ready-for-agent"],
          runner,
        ),
      ).toMatchObject({
        ok: true,
        code: "OK",
        data: {
          from: "ready-for-human",
          to: "ready-for-agent",
          labels: ["type:bug", "status:ready-for-agent"],
        },
      });
      const network = runner.requests.filter(
        (request) => request.command === "gh",
      );
      expect(network.length).toBeGreaterThan(0);
      for (const request of network) {
        expect(request.env?.GH_TOKEN).toBe(f.environment.ROLE_OPERATOR_TOKEN);
        expect(request.env).not.toHaveProperty("ROLE_BUILDER_TOKEN");
        expect(request.env).not.toHaveProperty("GITHUB_TOKEN");
        expect(request.args).not.toContain("auth");
      }
    },
  );

  it.each([
    ["triage", "inspect", "--issue", "9"],
    ["status", "9"],
  ])(
    "keeps the project profile for non-human commands: %j",
    async (...args) => {
      const f = await fixture();
      await writeFile(
        f.configFile,
        JSON.stringify({
          schemaVersion: 1,
          orchestrator: "human",
          credentials: {
            operator: { actor: "human", tokenEnv: "ROLE_OPERATOR_TOKEN" },
          },
          projects: [{ repository: "owner/repo", authProfile: "project" }],
          authProfiles: {
            project: {
              mode: "shared-login",
              actor: "builder",
              source: "token-env",
              tokenEnv: "ROLE_BUILDER_TOKEN",
            },
          },
        }),
      );
      const runner = new RoutingRunner(async (request) => {
        if (request.command === "git") return await f.basicGit(request);
        if (
          request.args?.some((arg) =>
            arg.includes("/contents/.agent-pipeline.yml"),
          )
        ) {
          return result(
            JSON.stringify({
              type: "file",
              encoding: "base64",
              content: Buffer.from(
                configToYaml(
                  testConfig({ authentication: { mode: "shared-login" } }),
                ),
              ).toString("base64"),
              sha: "e".repeat(40),
            }),
          );
        }
        return f.github(request);
      });
      expect(await f.invoke(args, runner)).toMatchObject({ ok: true });
      const network = runner.requests.filter(
        (request) => request.command === "gh",
      );
      expect(network.length).toBeGreaterThan(0);
      expect(
        network.every(
          (request) =>
            request.env?.GH_TOKEN === f.environment.ROLE_BUILDER_TOKEN &&
            !Object.hasOwn(request.env ?? {}, "ROLE_OPERATOR_TOKEN"),
        ),
      ).toBe(true);
    },
  );

  it.each(["missing binding", "missing token", "actor mismatch"] as const)(
    "refuses human authentication with %s instead of falling back to the project or ambient login",
    async (failure) => {
      const f = await fixture();
      await writeFile(
        f.configFile,
        JSON.stringify({
          schemaVersion: 1,
          orchestrator: "human",
          ...(failure === "missing binding"
            ? {}
            : {
                credentials: {
                  operator: { actor: "human", tokenEnv: "ROLE_OPERATOR_TOKEN" },
                },
              }),
          projects: [{ repository: "owner/repo", authProfile: "project" }],
          authProfiles: {
            project: {
              mode: "shared-login",
              actor: "builder",
              source: "gh-login",
            },
          },
        }),
      );
      if (failure === "missing token") delete f.environment.ROLE_OPERATOR_TOKEN;
      const runner = new RoutingRunner(async (request) => {
        if (request.command === "git") return await f.basicGit(request);
        expect(request.command).toBe("gh");
        expect(request.args).toEqual(["api", "user"]);
        expect(request.env?.GH_TOKEN).toBe(f.environment.ROLE_OPERATOR_TOKEN);
        return result(JSON.stringify({ login: "builder" }));
      });
      await expect(
        f.invoke(
          ["triage", "approve", "--issue", "9", "--state", "ready-for-agent"],
          runner,
        ),
      ).rejects.toMatchObject({
        outcome: {
          code: "UNAUTHORIZED",
          ...(failure === "actor mismatch"
            ? {
                message:
                  "The operator credential authenticated as builder, not configured actor human; correct ROLE_OPERATOR_TOKEN",
              }
            : {}),
        },
      });
      if (failure === "actor mismatch") {
        expect(
          runner.requests.filter((request) => request.command === "gh").length,
        ).toBeGreaterThan(0);
      } else {
        expect(runner.requests).toEqual([]);
      }
    },
  );

  it.each(["builder", "outsider"])(
    "refuses a correctly authenticated %s who is not a human approver",
    async (actor) => {
      const f = await fixture();
      await writeFile(
        f.configFile,
        JSON.stringify({
          schemaVersion: 1,
          orchestrator: "human",
          credentials: {
            operator: { actor, tokenEnv: "ROLE_OPERATOR_TOKEN" },
          },
          projects: [{ repository: "owner/repo", authProfile: "project" }],
          authProfiles: {
            project: {
              mode: "shared-login",
              actor: "builder",
              source: "token-env",
              tokenEnv: "ROLE_BUILDER_TOKEN",
            },
          },
        }),
      );
      const runner = new RoutingRunner(async (request) => {
        if (request.command === "git") return await f.basicGit(request);
        if (request.args?.join(" ") === "api user")
          return result(JSON.stringify({ login: actor }));
        return f.github(request);
      });
      await expect(
        f.invoke(
          ["triage", "approve", "--issue", "9", "--state", "ready-for-agent"],
          runner,
        ),
      ).rejects.toMatchObject({
        outcome: {
          code: "UNAUTHORIZED",
          message: `${actor} is not configured for the human approver role`,
        },
      });
      expect(
        runner.requests.some((request) =>
          request.args?.some((arg) => ["POST", "PUT", "PATCH"].includes(arg)),
        ),
      ).toBe(false);
    },
  );

  it.each([
    ["operate", "run", "--issue", "9"],
    ["agent", "run", "--role", "reviewer", "--pr", "7"],
    ["build", "push", "--issue", "9", "--lane-nonce", nonce],
    ["build", "sync", "--issue", "9", "--lane-nonce", nonce],
    [
      "build",
      "ci-findings",
      "--issue",
      "9",
      "--lane-nonce",
      nonce,
      "--pr",
      "7",
      "--sha",
      headSha,
    ],
  ])(
    "requires scoped credentials before any process for %j",
    async (...args) => {
      const f = await fixture([]);
      const runner = new RoutingRunner(() => {
        throw new Error("A process must not launch");
      });
      await expect(f.invoke(args, runner)).rejects.toMatchObject({
        outcome: { code: "UNAUTHORIZED" },
      });
      expect(runner.requests).toEqual([]);
    },
  );

  it.each([
    ["operate", "run", "--issue", "1,,2"],
    ["operate", "run", "--issue", "9", "--concurrency", "9"],
    ["operate", "run", "--issue", "9", "--max-steps", "101"],
    ["operate", "run", "--issue", "9", "--timeout-ms", "86400001"],
    ["operate", "run", "--issue", "9", "--worker-timeout-ms", "0"],
    ["operate", "run", "--issue", "9", "--max-ai-credits", "Infinity"],
    ["operate", "run", "--issue", "9", "--max-ai-credits", "1"],
    [
      "agent",
      "run",
      "--role",
      "builder",
      "--issue",
      "9",
      "--runtime",
      "copilot",
      "--max-ai-credits",
      "29",
    ],
    ["operate", "run", "--issue", "9007199254740992"],
    ["operate", "run", "--issue", "9", "--runtime", "codex"],
    [
      "operate",
      "run",
      "--issue",
      "9",
      "--runtime",
      "claude",
      "--runtime",
      "copilot",
    ],
    ["operate", "run", "--issue", "9", "--unknown"],
    ["operate", "inspect", "9"],
    ["operate", "inspect", "--issue", "9"],
    ["operate", "recover", "--issue", "9", "--issue", "10"],
    ["agent", "run", "--role", "builder", "--issue", "9", "--pr", "7"],
    ["agent", "run", "--role", "operator", "--issue", "9"],
    ["agent", "run", "--role", "builder", "--issue", "9", "--effort", "cheap"],
    ["agent", "run", "--role", "builder", "--issue", "9", "--model"],
    [
      "agent",
      "run",
      "--role",
      "builder",
      "--issue",
      "9",
      "--model",
      "two\nlines",
    ],
    [
      "agent",
      "run",
      "--role",
      "builder",
      "--issue",
      "9",
      "--namespace",
      "source",
    ],
    [
      "agent",
      "run",
      "--role",
      "reviewer",
      "--pr",
      "7",
      "--namespace",
      "two\nlines",
    ],
    ["agent", "run", "--role", "reviewer", "--pr", "7", "--namespace"],
    ["integration", "install", "--runtime", "copilot", "--scope", "global"],
    [
      "integration",
      "install",
      "--runtime",
      "copilot",
      "--scope",
      "user",
      "--dry-run",
      "maybe",
    ],
    [
      "integration",
      "install",
      "--runtime",
      "copilot",
      "--scope",
      "user",
      "--typo",
    ],
    ["build", "push", "--issue", "9", "--lane-nonce", nonce, "--typo"],
    ["build", "sync", "--issue", "9", "--lane-nonce", nonce, "--typo"],
    ["build", "sync", "--issue", "9", "--lane-nonce", "invalid"],
    ["build", "sync", "--issue", "9007199254740992", "--lane-nonce", nonce],
  ])("rejects malformed arguments without effects: %j", async (...args) => {
    const f = await fixture();
    await writeFile(f.configFile, "schemaVersion: broken");
    const runner = new RoutingRunner(() => {
      throw new Error("A process must not launch");
    });
    await expect(f.invoke(args, runner)).rejects.toMatchObject({
      outcome: { code: "INVALID_INPUT" },
    });
    expect(runner.requests).toEqual([]);
  });

  const plan = JSON.stringify({
    version: 1,
    epic: 9,
    tasks: [
      {
        id: "implementation",
        title: "Implement",
        owner: "builder",
        acceptanceCriteria: ["passes"],
        commands: ["test"],
      },
    ],
  });
  it.each([
    ["triager", ["triage", "inspect", "--issue", "9"]],
    ["planner", ["plan-epic", "propose", "--issue", "9", "--plan-json", plan]],
    ["planner", ["plan-epic", "inspect", "--issue", "9"]],
    ["plan-checker", ["plan-epic", "check", "--issue", "9"]],
    ["builder", ["build", "push", "--issue", "9", "--lane-nonce", nonce]],
    ["reviewer", ["review", "scope", "--pr", "7"]],
    ["ci-healer", ["heal-ci", "inspect", "--pr", "7"]],
    ["shipper", ["ship", "check", "--pr", "7"]],
    ["deployer", ["deploy", "check", "--pr", "7"]],
    ["releaser", ["release", "check", "--pr", "7"]],
    [
      "operator",
      ["triage", "approve", "--issue", "9", "--state", "ready-for-agent"],
    ],
    [
      "operator",
      ["plan-epic", "approve", "--issue", "9", "--digest", "f".repeat(64)],
    ],
    ["operator", ["release", "authorize", "--pr", "7"]],
    ["operator", ["handoff", "claim", "--issue", "9", "--nonce", "1234abcd"]],
  ] as const)("selects only the explicit %s credential", async (role, args) => {
    const f = await fixture();
    const runner = new RoutingRunner(async (request) => {
      if (request.command === "git") return await f.basicGit(request);
      if (request.args?.join(" ") === "api user") return f.identity(request);
      throw new OutcomeError("BLOCKED", "Transport boundary reached");
    });
    await expect(f.invoke([...args], runner)).rejects.toMatchObject({
      outcome: { code: "BLOCKED" },
    });
    const network = runner.requests.filter(
      (request) => request.command === "gh",
    );
    expect(network.length).toBeGreaterThanOrEqual(2);
    for (const request of network) {
      expect(request.githubAuth).toBe(true);
      expect(request.env?.GH_TOKEN).toBe(`opaque-${role}-credential-fixture`);
      expect(request.env?.GITHUB_TOKEN).toBeUndefined();
      expect(request.env?.ANTHROPIC_API_KEY).toBeUndefined();
      expect(
        Object.keys(request.env ?? {}).filter((name) =>
          name.startsWith("ROLE_"),
        ),
      ).toEqual([]);
    }
    expect(
      runner.requests
        .filter((request) => request.command === "git")
        .every((request) => request.env?.GH_TOKEN === undefined),
    ).toBe(true);
    expect(
      runner.requests.some((request) => request.args?.includes("switch")),
    ).toBe(false);
  });

  it("requires the handoff claimant's configured operator token without ambient fallback", async () => {
    const f = await fixture();
    const user = parseUserConfigText(
      await readFile(f.configFile, "utf8"),
      f.configFile,
    );
    user.credentials = {
      ...user.credentials,
      operator: {
        actor: "human",
        tokenEnv: "AGENT_PIPELINE_GITHUB_TOKEN",
      },
    };
    await writeFile(f.configFile, JSON.stringify(user));
    const runner = new RoutingRunner(async (request) => {
      if (request.command === "git") return await f.basicGit(request);
      throw new Error("Missing operator token must not reach GitHub");
    });
    await expect(
      f.invoke(
        ["handoff", "claim", "--issue", "9", "--nonce", "1234abcd"],
        runner,
      ),
    ).rejects.toMatchObject({
      outcome: {
        code: "UNAUTHORIZED",
        message: expect.stringContaining(
          "AGENT_PIPELINE_GITHUB_TOKEN",
        ) as unknown,
      },
    });
    expect(
      runner.requests.filter((request) => request.command === "gh"),
    ).toEqual([]);
  });

  it("refuses actor mismatch before repository API access", async () => {
    const f = await fixture(["reviewer"]);
    const runner = new RoutingRunner(async (request) =>
      request.command === "git"
        ? await f.basicGit(request)
        : result('{"login":"builder"}'),
    );
    await expect(
      f.invoke(["review", "scope", "--pr", "7"], runner),
    ).rejects.toMatchObject({
      outcome: {
        code: "UNAUTHORIZED",
        message: expect.stringContaining(
          "not configured actor reviewer",
        ) as unknown,
      },
    });
    expect(
      runner.requests.filter((request) => request.command === "gh"),
    ).toHaveLength(1);
  });

  it("retains ambient manual reads when no matching binding exists", async () => {
    const f = await fixture([]);
    const runner = new RoutingRunner(async (request) => {
      if (request.command === "git") return await f.basicGit(request);
      throw new OutcomeError("BLOCKED", "Ambient read reached");
    });
    await expect(
      f.invoke(["review", "scope", "--pr", "7"], runner),
    ).rejects.toMatchObject({ outcome: { code: "BLOCKED" } });
    const calls = runner.requests.filter((request) => request.command === "gh");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.args).not.toEqual(["api", "user"]);
    expect(calls[0]!.env?.GH_TOKEN).toBe(f.environment.GH_TOKEN);
  });

  it("enforces policy and missing managed credentials at programmatic ingress", async () => {
    const f = await fixture([]);
    f.environment.AGENT_PIPELINE_ROLE = "reviewer";
    const runner = new RoutingRunner(() => {
      throw new Error("A process must not launch");
    });
    await expect(
      f.invoke(["review", "scope", "--pr", "7"], runner),
    ).rejects.toMatchObject({
      outcome: {
        code: "UNAUTHORIZED",
        message: expect.stringContaining("reviewer") as unknown,
      },
    });
    await expect(f.invoke(["init"], runner)).rejects.toMatchObject({
      outcome: { code: "UNAUTHORIZED" },
    });
    expect(runner.requests).toEqual([]);
  });

  it("uses matching credentials for a policy-allowed managed read", async () => {
    const f = await fixture(["reviewer", "builder", "operator"]);
    Object.assign(f.environment, {
      AGENT_PIPELINE_ROLE: "reviewer",
      AGENT_PIPELINE_ISSUE: "9",
      AGENT_PIPELINE_PR: "7",
      AGENT_PIPELINE_WORKTREE: f.repo,
    });

    const runner = new RoutingRunner(async (request) => {
      if (request.command === "git") return await f.basicGit(request);
      if (request.args?.join(" ") === "api user") return f.identity(request);
      throw new OutcomeError("BLOCKED", "Managed read boundary reached");
    });
    await expect(
      f.invoke(["review", "scope", "--pr", "7"], runner),
    ).rejects.toMatchObject({ outcome: { code: "BLOCKED" } });
    expect(
      runner.requests
        .filter((request) => request.command === "gh")
        .every(
          (request) =>
            request.env?.GH_TOKEN === f.environment.ROLE_REVIEWER_TOKEN,
        ),
    ).toBe(true);
  });

  it("keeps persisted plan inspection in the managed checker's credential scope", async () => {
    const f = await fixture(["planner", "plan-checker"]);
    f.environment.AGENT_PIPELINE_ROLE = "plan-checker";
    f.environment.AGENT_PIPELINE_ISSUE = "9";
    const runner = new RoutingRunner(async (request) => {
      if (request.command === "git") return await f.basicGit(request);
      if (request.args?.join(" ") === "api user") return f.identity(request);
      throw new OutcomeError("BLOCKED", "Managed plan inspection reached");
    });
    await expect(
      f.invoke(["plan-epic", "inspect", "--issue", "9"], runner),
    ).rejects.toMatchObject({ outcome: { code: "BLOCKED" } });
    expect(
      runner.requests
        .filter((request) => request.command === "gh")
        .every(
          (request) =>
            request.env?.GH_TOKEN === f.environment.ROLE_PLAN_CHECKER_TOKEN,
        ),
    ).toBe(true);
  });

  it.each([
    ["operate", "run", "--issue", "9"],
    ["operate", "recover", "--issue", "9"],
    ["agent", "run", "--role", "builder", "--issue", "9"],
    [
      "integration",
      "install",
      "--runtime",
      "copilot",
      "--scope",
      "project",
      "--dry-run",
    ],
    ["triage", "approve", "--issue", "9", "--state", "ready-for-agent"],
    ["plan-epic", "approve", "--issue", "9", "--digest", "f".repeat(64)],
    ["epic", "materialize", "--epic", "9"],
    ["retry", "reset", "--issue", "9", "--reason", "Human decision"],
    ["operate", "bind", "--issue", "9", "--pr", "7"],
    ["decide", "record"],
    ["release", "authorize", "--pr", "7"],
    ["review", "post", "--pr", "7"],
  ])("denies worker elevation: %j", async (...args) => {
    const f = await fixture();
    f.environment.AGENT_PIPELINE_ROLE = "builder";
    const runner = new RoutingRunner(() => {
      throw new Error("A process must not launch");
    });
    await expect(f.invoke(args, runner)).rejects.toMatchObject({
      outcome: { code: "UNAUTHORIZED" },
    });
    expect(runner.requests).toEqual([]);
  });

  it("honors the supplied user configuration environment for local core commands", async () => {
    const f = await fixture(["builder"]);
    const runner = new RoutingRunner(() => {
      throw new Error("No process expected");
    });
    const outcome = await f.invoke(["config", "user"], runner);
    expect(JSON.stringify(outcome)).toContain(f.configFile);
    expect(runner.requests).toEqual([]);
  });
});

describe("configured credential expiry reporting", () => {
  const references = {
    builder: { actor: "builder", tokenEnv: "ROLE_BUILDER_TOKEN" },
    reviewer: { actor: "reviewer", tokenEnv: "ROLE_REVIEWER_TOKEN" },
    operator: { actor: "human", tokenEnv: "ROLE_OPERATOR_TOKEN" },
  };
  const expiryHeader = (date: Date) =>
    `Github-Authentication-Token-Expiration: ${date
      .toISOString()
      .replace("T", " ")
      .replace(/\.\d{3}Z$/, " UTC")}\n`;
  async function doctorFixture() {
    const f = await fixture(["builder", "reviewer", "operator"]);
    const config = testConfig();
    await writeFile(
      path.join(f.repo, ".agent-pipeline.yml"),
      configToYaml(config),
    );
    const runner = (
      probe: (request: ProcessRequest) => ReturnType<typeof result>,
      authFailure = false,
    ) =>
      new RoutingRunner(async (request) => {
        if (request.command === "git") return await f.basicGit(request);
        const joined = request.args?.join(" ");
        if (joined === "api --include user") return probe(request);
        if (joined === "api user" && authFailure)
          return result(
            "",
            1,
            `Bad credentials: ${f.environment.ROLE_OPERATOR_TOKEN}`,
          );
        if (joined === "auth status") return result();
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
        return f.github(request);
      });
    return { ...f, runner };
  }

  it.each(["legacy", "strict"] as const)(
    "reports present, absent and unreadable for each configured %s credential",
    async (mode) => {
      const f = await doctorFixture();
      if (mode === "strict") {
        f.environment.UNRELATED_PROFILE_TOKEN = "unrelated-profile-secret";
        await writeFile(
          f.configFile,
          JSON.stringify({
            schemaVersion: 1,
            orchestrator: "human",
            projects: [{ repository: "owner/repo", authProfile: "work" }],
            credentials: {
              triager: {
                actor: "triager",
                tokenEnv: "UNRELATED_PROFILE_TOKEN",
              },
            },
            authProfiles: {
              work: { mode: "strict", credentials: references },
              other: {
                mode: "shared-login",
                actor: "other",
                source: "token-env",
                tokenEnv: "UNRELATED_PROFILE_TOKEN",
              },
            },
          }),
        );
      }
      const date = new Date(Date.now() + 60 * 86_400_000);
      const runner = f.runner((request) => {
        if (request.env?.GH_TOKEN === f.environment.ROLE_BUILDER_TOKEN)
          return result(`HTTP/2.0 200 OK\n${expiryHeader(date)}\n{}`);
        if (request.env?.GH_TOKEN === f.environment.ROLE_REVIEWER_TOKEN)
          return result("HTTP/2.0 200 OK\n\n{}");
        return result("", 1, `unreadable ${f.environment.ROLE_OPERATOR_TOKEN}`);
      });
      const outcome = await f.invoke(["repository", "doctor"], runner);
      expect(outcome).toMatchObject({
        ok: true,
        data: {
          expired: false,
          credentialExpirations: [
            {
              roles: ["builder"],
              actor: "builder",
              expiry: {
                state: "present",
                value: date.toISOString().replace(/\.\d{3}Z$/, ".000Z"),
              },
            },
            {
              roles: ["reviewer"],
              actor: "reviewer",
              expiry: { state: "absent" },
            },
            {
              roles: ["operator"],
              actor: "human",
              expiry: { state: "unreadable" },
            },
          ],
          warnings: [
            expect.stringContaining("expiry is unreadable") as unknown,
          ],
        },
      });
      const probes = runner.requests.filter(
        (request) => request.args?.join(" ") === "api --include user",
      );
      expect(probes).toHaveLength(3);
      expect(probes.map((request) => request.env?.GH_TOKEN)).toEqual([
        f.environment.ROLE_BUILDER_TOKEN,
        f.environment.ROLE_REVIEWER_TOKEN,
        f.environment.ROLE_OPERATOR_TOKEN,
      ]);
      for (const secret of [
        f.environment.ROLE_BUILDER_TOKEN,
        f.environment.ROLE_REVIEWER_TOKEN,
        f.environment.ROLE_OPERATOR_TOKEN,
        f.environment.UNRELATED_PROFILE_TOKEN,
      ]) {
        if (secret !== undefined)
          expect(JSON.stringify(outcome)).not.toContain(secret);
      }
    },
  );

  it("reports an unavailable configured role as unreadable without substituting ambient authentication", async () => {
    const f = await doctorFixture();
    delete f.environment.ROLE_REVIEWER_TOKEN;
    const runner = f.runner(() => result("HTTP/2.0 200 OK\n\n{}"));
    expect(await f.invoke(["repository", "doctor"], runner)).toMatchObject({
      ok: true,
      data: {
        credentialExpirations: [
          { roles: ["builder"], expiry: { state: "absent" } },
          { roles: ["reviewer"], expiry: { state: "unreadable" } },
          { roles: ["operator"], expiry: { state: "absent" } },
        ],
      },
    });
    expect(
      runner.requests.filter(
        (request) => request.args?.join(" ") === "api --include user",
      ),
    ).toHaveLength(2);
  });

  it("refuses a reported expired credential before authenticating the main doctor request", async () => {
    const f = await doctorFixture();
    const date = new Date(Date.now() - 86_400_000);
    const runner = f.runner(() =>
      result(`HTTP/2.0 401 Unauthorized\n${expiryHeader(date)}\n{}`, 1),
    );
    await expect(
      f.invoke(["repository", "doctor"], runner),
    ).rejects.toMatchObject({
      outcome: {
        code: "UNAUTHORIZED",
        data: {
          expired: true,
          credentialExpirations: expect.arrayContaining([
            expect.objectContaining({
              expiry: {
                state: "present",
                value: date.toISOString().replace(/\.\d{3}Z$/, ".000Z"),
              },
            }),
          ]) as unknown,
        },
      },
    });
    expect(
      runner.requests.some(
        (request) => request.args?.join(" ") === "auth status",
      ),
    ).toBe(false);
  });

  it("retains unreadable expiry evidence when the active credential cannot authenticate", async () => {
    const f = await doctorFixture();
    const runner = f.runner(
      () =>
        result("", 1, `Bad credentials: ${f.environment.ROLE_OPERATOR_TOKEN}`),
      true,
    );
    await expect(
      f.invoke(["repository", "doctor"], runner),
    ).rejects.toMatchObject({
      outcome: {
        code: "UNAUTHORIZED",
        data: {
          credentialExpirations: [
            { expiry: { state: "unreadable" } },
            { expiry: { state: "unreadable" } },
            { expiry: { state: "unreadable" } },
          ],
          authentication: { detail: "Bad credentials: [REDACTED]" },
        },
      },
    });
  });

  it("checks a shared repository login once and reports every role using it", async () => {
    const f = await doctorFixture();
    await writeFile(
      f.configFile,
      JSON.stringify({
        schemaVersion: 1,
        orchestrator: "human",
        projects: [{ repository: "owner/repo", authProfile: "work" }],
        authProfiles: {
          work: {
            mode: "shared-login",
            actor: "builder",
            source: "token-env",
            tokenEnv: "ROLE_BUILDER_TOKEN",
          },
        },
      }),
    );
    const runner = f.runner(() =>
      result(
        `HTTP/2.0 401 Unauthorized\n${expiryHeader(new Date(Date.now() - 86_400_000))}\n{}`,
        1,
      ),
    );
    await expect(
      f.invoke(["repository", "doctor"], runner),
    ).rejects.toMatchObject({
      outcome: {
        code: "UNAUTHORIZED",
        data: {
          credentialExpirations: [
            {
              roles: [
                "triager",
                "planner",
                "plan-checker",
                "builder",
                "reviewer",
                "ci-healer",
                "shipper",
                "deployer",
                "releaser",
                "operator",
                "orchestrator",
              ],
              actor: "builder",
              expiry: { state: "present" },
            },
          ],
        },
      },
    });
    expect(
      runner.requests.filter(
        (request) => request.args?.join(" ") === "api --include user",
      ),
    ).toHaveLength(1);
  });

  it("logs the same near-expiry warning before running the supervisor and still runs", async () => {
    const f = await doctorFixture();
    const date = new Date(Date.now() + 10 * 86_400_000);
    const runner = f.runner((request) =>
      result(
        request.env?.GH_TOKEN === f.environment.ROLE_BUILDER_TOKEN
          ? `HTTP/2.0 200 OK\n${expiryHeader(date)}\n{}`
          : "HTTP/2.0 200 OK\n\n{}",
      ),
    );
    const warning = `builder credential for builder expires within 30 days at ${date.toISOString().replace(/\.\d{3}Z$/, ".000Z")}; renew it.`;
    expect(await f.invoke(["repository", "doctor"], runner)).toMatchObject({
      ok: true,
      data: { warnings: [warning], expired: false },
    });
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const operate = vi.spyOn(scheduler, "operateRun").mockImplementation(() => {
      expect(stderr).toHaveBeenCalledWith(`WARNING: ${warning}\n`);
      return Promise.resolve({
        runtime: "claude" as const,
        concurrency: 1,
        requested: 1,
        uniqueIssues: 1,
        elapsedMs: 1,
        workerCount: 0,
        lanes: [],
      });
    });
    const outcome = await f.invoke(["operate", "run", "--issue", "9"], runner);
    expect(operate).toHaveBeenCalledOnce();
    expect(outcome).toMatchObject({
      ok: true,
      data: { warnings: [warning], expired: false },
    });
    for (const secret of [
      f.environment.ROLE_BUILDER_TOKEN!,
      f.environment.ROLE_REVIEWER_TOKEN!,
      f.environment.ROLE_OPERATOR_TOKEN!,
    ]) {
      expect(JSON.stringify(outcome)).not.toContain(secret);
      expect(JSON.stringify(stderr.mock.calls)).not.toContain(secret);
    }
  });
});

describe("registered supervisor and installation commands", () => {
  it("deduplicates repeated/comma-separated issue input through the supervisor dry-run", async () => {
    const f = await fixture(["builder"]);
    const runner = new RoutingRunner(async (request) =>
      request.command === "git" ? await f.basicGit(request) : f.github(request),
    );
    const outcome = await f.invoke(
      [
        "operate",
        "run",
        "--issue",
        "9,10",
        "--issue",
        "9",
        "--dry-run",
        "--concurrency",
        "2",
      ],
      runner,
    );
    expect(outcome).toMatchObject({
      ok: true,
      data: {
        runtime: "claude",
        concurrency: 2,
        requested: 3,
        uniqueIssues: 2,
        workerCount: 0,
        lanes: [
          { issue: 9, status: "dry-run" },
          { issue: 10, status: "dry-run" },
        ],
      },
    });
    expect(await readdir(path.join(f.repo, ".git"))).toEqual([]);
    expect(
      runner.requests.every((request) =>
        ["gh", "git"].includes(request.command),
      ),
    ).toBe(true);
  });

  it("keeps individual lane failures visible in a completed scan", async () => {
    const f = await fixture(["builder"]);
    const runner = new RoutingRunner(async (request) => {
      if (request.command === "git") return await f.basicGit(request);
      if (request.args?.[1] === "repos/owner/repo/issues/10")
        throw new OutcomeError("NOT_FOUND", "Issue is absent");
      return f.github(request);
    });
    const outcome = await f.invoke(
      ["operate", "run", "--issue", "9,10", "--dry-run"],
      runner,
    );
    expect(outcome).toMatchObject({
      ok: true,
      message: expect.stringContaining("1 lane failures") as unknown,
      data: {
        lanes: [
          { status: "dry-run" },
          { issue: 10, status: "parked", error: { code: "NOT_FOUND" } },
        ],
      },
    });
  });

  it("reports unclassified dependency errors as failed lanes, not ordinary parking", async () => {
    const f = await fixture(["builder"]);
    const runner = new RoutingRunner(async (request) => {
      if (request.command === "git") return await f.basicGit(request);
      if (request.args?.[1] === "repos/owner/repo/issues/10")
        throw new Error("Fixture dependency failure");
      return f.github(request);
    });
    const outcome = await f.invoke(
      ["operate", "run", "--issue", "9,10", "--dry-run"],
      runner,
    );
    expect(outcome.message).toContain("1 lane failures");
    expect(outcome).toMatchObject({
      data: {
        lanes: [
          { status: "dry-run" },
          { issue: 10, status: "parked", reason: "INTERNAL" },
        ],
      },
    });
  });

  it.each([
    {
      argv: ["operate", "run", "--issue", "9"],
      code: "NOT_FOUND",
    },
    {
      argv: ["agent", "run", "--role", "builder", "--issue", "9"],
      code: "COMMAND_FAILED",
    },
  ])(
    "reports a missing lane checkout through $argv",
    async ({ argv, code }) => {
      const f = await fixture(["builder"]);
      const state = path.join(f.repo, ".git/agent-pipeline");
      const worktree = path.join(state, "worktrees/issue-9");
      await mkdir(path.join(state, "lanes"), { recursive: true });
      await writeFile(
        path.join(state, "lanes/9.json"),
        JSON.stringify({
          version: 1,
          repository: "owner/repo",
          issue: 9,
          nonce,
          branch: `agent-pipeline/issue-9-${nonce.slice(0, 8)}`,
          worktree,
          baseSha,
        }),
      );
      const runner = new RoutingRunner(async (request) => {
        expect(["git", "gh"]).toContain(request.command);
        if (request.args?.includes("repos/owner/repo/issues/9")) {
          return result(
            JSON.stringify({
              number: 9,
              title: "Fixture issue",
              body: "Acceptance criteria",
              state: "open",
              labels: [
                { name: "type:bug" },
                { name: "status:ready-for-agent" },
              ],
            }),
          );
        }
        return request.command === "git"
          ? await f.basicGit(request)
          : f.github(request);
      });
      expect(await f.invoke(argv, runner)).toMatchObject({
        ok: false,
        code,
        message: expect.stringContaining(worktree) as unknown,
        data: { workerCount: 0 },
      });
      await expect(
        f.invoke(["operate", "recover", "--issue", "9"], runner),
      ).rejects.toMatchObject({
        outcome: {
          code: "NOT_FOUND",
          message: expect.stringContaining(worktree) as unknown,
        },
      });
    },
  );

  it("reports Copilot credit limits explicitly as per-worker rather than aggregate", async () => {
    const f = await fixture(["builder"]);
    const runner = new RoutingRunner(async (request) =>
      request.command === "git" ? await f.basicGit(request) : f.github(request),
    );
    expect(
      await f.invoke(
        [
          "operate",
          "run",
          "--issue",
          "9",
          "--runtime",
          "copilot",
          "--max-ai-credits",
          "30",
          "--dry-run",
        ],
        runner,
      ),
    ).toMatchObject({
      ok: true,
      data: {
        creditBudget: { scope: "per-worker", maxAiCredits: 30 },
        workerCount: 0,
      },
    });
  });
  it("routes a PR stage using only reviewer credentials, without builder or model access", async () => {
    const f = await fixture(["reviewer"]);
    const runner = new RoutingRunner(async (request) =>
      request.command === "git" ? await f.basicGit(request) : f.github(request),
    );
    const outcome = await f.invoke(
      [
        "agent",
        "run",
        "--role",
        "reviewer",
        "--pr",
        "7",
        "--namespace",
        "source",
        "--runtime",
        "copilot",
        "--dry-run",
      ],
      runner,
    );
    expect(outcome).toMatchObject({
      ok: true,
      data: {
        role: "reviewer",
        runtime: "copilot",
        issue: 9,
        pr: 7,
        namespace: "source",
        execution: "dry-run",
        delivery: "not-asserted",
        workerCount: 0,
      },
    });
    expect(
      runner.requests
        .filter((request) => request.command === "gh")
        .every(
          (request) =>
            request.env?.GH_TOKEN === f.environment.ROLE_REVIEWER_TOKEN,
        ),
    ).toBe(true);
  });

  it.each([false, true])(
    "isolates worker credentials, redacts errors and forwards spawn/cancellation (abort=%s)",
    async (cancel) => {
      const f = await fixture(["triager", "builder", "reviewer"]);
      const user = parseUserConfigText(
        await readFile(f.configFile, "utf8"),
        f.configFile,
      );
      await writeFile(
        f.configFile,
        JSON.stringify({
          ...user,
          runtimePolicy: {
            claude: {
              defaults: { model: "default-model", effort: "high" },
              roles: { triager: { effort: "xhigh" } },
            },
          },
        }),
      );
      const controller = new AbortController();
      let worker: ProcessRequest | undefined;
      const runner = new RoutingRunner(async (request) => {
        if (request.command === "git") return await f.basicGit(request);
        if (request.command === "gh") return f.github(request);
        expect(request.command).toBe("claude");
        worker = request;
        request.onSpawn?.(process.pid);
        if (cancel) controller.abort();
        return result(
          "",
          1,
          [
            f.environment.ROLE_TRIAGER_TOKEN,
            f.environment.ROLE_BUILDER_TOKEN,
            f.environment.GH_TOKEN,
            f.environment.ANTHROPIC_API_KEY,
          ].join(" "),
        );
      });
      const outcome = await f.invoke(
        [
          "agent",
          "run",
          "--role",
          "triager",
          "--issue",
          "9",
          "--model",
          "task-model",
        ],
        runner,
        controller.signal,
      );
      expect(outcome).toMatchObject({
        ok: false,
        data: { workerCount: 1, delivery: "not-asserted" },
      });
      expect(worker?.env?.ROLE_TRIAGER_TOKEN).toBe(
        f.environment.ROLE_TRIAGER_TOKEN,
      );
      const args = worker?.args ?? [];
      expect(args[args.indexOf("--model") + 1]).toBe("task-model");
      expect(args[args.indexOf("--effort") + 1]).toBe("xhigh");
      expect(worker?.env?.ROLE_BUILDER_TOKEN).toBeUndefined();
      expect(worker?.env?.ROLE_REVIEWER_TOKEN).toBeUndefined();
      expect(worker?.env?.GH_TOKEN).toBeUndefined();
      expect(worker?.env?.GITHUB_TOKEN).toBeUndefined();
      expect(worker?.githubAuth).toBeUndefined();
      expect(worker?.env?.AGENT_PIPELINE_ROLE).toBe("triager");
      expect(worker?.env?.AGENT_PIPELINE_ISSUE).toBe("9");
      expect(worker?.env?.HOME).toBe(f.home);
      expect(worker?.onSpawn).toBeTypeOf("function");
      expect(worker?.signal?.aborted).toBe(cancel);
      const terminalRequest = runner.requests.find((request) =>
        request.args?.includes("PATCH"),
      );
      const terminalBody = (
        JSON.parse(terminalRequest!.input!) as { body: string }
      ).body;
      expect(decodeArtifact(terminalBody, "retry-stage")?.status).toBe(
        cancel ? "stopped" : "machinery-failed",
      );
      for (const name of [
        "ROLE_TRIAGER_TOKEN",
        "ROLE_BUILDER_TOKEN",
        "GH_TOKEN",
        "ANTHROPIC_API_KEY",
      ]) {
        expect(JSON.stringify(outcome)).not.toContain(f.environment[name]);
      }
    },
  );

  it("authenticates terminal persistence independently of an already cancelled supervisor", async () => {
    const f = await fixture(["triager"]);
    const controller = new AbortController();
    const runner = new RoutingRunner(async (request) => {
      if (request.command === "git") return await f.basicGit(request);
      expect(request.signal?.aborted).not.toBe(true);
      return f.github(request);
    });
    vi.spyOn(scheduler, "runAgentStage").mockImplementation(
      async (_options, dependencies) => {
        controller.abort();
        await dependencies.retryStage({
          issue: 9,
          stageId: nonce,
          role: "triager",
          status: "machinery-failed",
          code: "COMMAND_FAILED",
        });
        throw new OutcomeError(
          "COMMAND_FAILED",
          "Fixture cancelled after persistence",
        );
      },
    );
    await expect(
      f.invoke(
        ["agent", "run", "--role", "triager", "--issue", "9"],
        runner,
        controller.signal,
      ),
    ).rejects.toMatchObject({
      outcome: {
        code: "COMMAND_FAILED",
        message: "Fixture cancelled after persistence",
      },
    });
    const posted = runner.requests.find((request) =>
      request.args?.includes("POST"),
    );
    expect(
      decodeArtifact(
        (JSON.parse(posted!.input!) as { body: string }).body,
        "retry-stage",
      ),
    ).toMatchObject({
      status: "machinery-failed",
      code: "COMMAND_FAILED",
    });
  });

  it("pins real worker CLI calls to the supervisor despite an older global binary", async () => {
    const f = await fixture(["triager"]);
    const oldBin = path.join(f.root, "old-bin");
    await mkdir(oldBin);
    await writeFile(
      path.join(oldBin, "agent-pipeline"),
      "#!/bin/sh\necho old-version\n",
      { mode: 0o755 },
    );
    await writeFile(
      path.join(f.root, "agent-pipeline"),
      "console.log('exact-supervisor-version');\n",
    );
    f.environment.PATH = `${oldBin}${path.delimiter}${f.environment.PATH ?? ""}`;
    let observed: string | undefined;
    const runner = new RoutingRunner(async (request) => {
      if (request.command === "git") return await f.basicGit(request);
      if (request.command === "gh") return f.github(request);
      expect(request.command).toBe("claude");
      const invoked = await new NodeProcessRunner().run({
        ...request,
        command: "agent-pipeline",
        args: ["--version"],
      });
      observed = invoked.stdout.trim();
      return invoked;
    });
    const outcome = await f.invoke(
      ["agent", "run", "--role", "triager", "--issue", "9"],
      runner,
    );
    expect(outcome).toMatchObject({ ok: true, data: { workerCount: 1 } });
    expect(observed).toBe("exact-supervisor-version");
  });

  it.each(["OUTPUT_LIMIT", "TIMEOUT", "CANCELLED"] as const)(
    "preserves the worker's %s reason in agent run JSON",
    async (code) => {
      const f = await fixture(["triager"]);
      const controller = new AbortController();
      const runner = new RoutingRunner(async (request) => {
        if (request.command === "git") return await f.basicGit(request);
        if (request.command === "gh") return f.github(request);
        request.onSpawn?.(process.pid);
        if (code === "OUTPUT_LIMIT") {
          throw new OutcomeError(
            "OUTPUT_LIMIT",
            "Process output exceeded limit",
            {
              maxOutputBytes: 1024,
              outputBytes: 2048,
            },
          );
        }
        if (code === "CANCELLED") controller.abort();
        return {
          ...result("", 1),
          timedOut: code === "TIMEOUT",
          signal: "SIGTERM" as const,
        };
      });
      const outcome = await f.invoke(
        [
          "agent",
          "run",
          "--role",
          "triager",
          "--issue",
          "9",
          "--timeout-ms",
          "10000",
        ],
        runner,
        controller.signal,
      );
      expect(outcome).toMatchObject({
        ok: false,
        code: code === "OUTPUT_LIMIT" ? "OUTPUT_LIMIT" : "COMMAND_FAILED",
        data: {
          execution: "failed",
          delivery: "not-asserted",
          observation: {
            error: { code },
            workers: [{ failure: code, stopReason: { code } }],
          },
        },
      });
      expect(outcome.message).not.toBe(
        "Role stage failed; delivery is not asserted",
      );
      if (code === "OUTPUT_LIMIT") {
        expect(outcome).toMatchObject({
          data: {
            observation: {
              error: { data: { maxOutputBytes: 1024, outputBytes: 2048 } },
              workers: [
                {
                  stopReason: {
                    data: { maxOutputBytes: 1024, outputBytes: 2048 },
                  },
                },
              ],
            },
          },
        });
      }
      if (code === "CANCELLED") {
        expect(outcome).toMatchObject({
          data: {
            observation: {
              error: {
                data: {
                  workerStopReason: { code: "CANCELLED" },
                  followUpError: { code: "COMMAND_FAILED" },
                },
              },
            },
          },
        });
      }
      expect(JSON.parse(JSON.stringify(outcome))).toEqual(outcome);
    },
  );

  it("forwards cancellation to lazy identity verification and blocks the subsequent API request", async () => {
    const f = await fixture(["reviewer"]);
    const controller = new AbortController();
    const runner = new RoutingRunner(async (request) => {
      if (request.command === "git") return await f.basicGit(request);
      expect(request.args).toEqual(["api", "user"]);
      expect(request.signal).toBe(controller.signal);
      controller.abort();
      return f.identity(request);
    });
    await expect(
      f.invoke(["review", "scope", "--pr", "7"], runner, controller.signal),
    ).rejects.toMatchObject({ outcome: { code: "COMMAND_FAILED" } });
    expect(
      runner.requests.filter((request) => request.command === "gh"),
    ).toHaveLength(1);
  });

  it("scopes immutable-base fetch to the requested stage actor", async () => {
    const f = await fixture(["triager"]);
    let absent = true;
    const runner = new RoutingRunner(async (request) => {
      if (request.command === "git") {
        if (request.args?.includes("cat-file") && absent) {
          absent = false;
          return result("", 1);
        }
        return await f.basicGit(request);
      }
      if (request.command === "gh") return f.github(request);
      request.onSpawn?.(process.pid);
      return result();
    });
    const outcome = await f.invoke(
      ["agent", "run", "--role", "triager", "--issue", "9"],
      runner,
    );
    expect(outcome, JSON.stringify(outcome)).toMatchObject({
      ok: true,
      data: { execution: "completed", workerCount: 1 },
    });
    const transport = runner.requests.find(
      (request) => request.command === "git" && request.args?.includes("fetch"),
    );
    expect(transport?.githubAuth).toBe(true);
    expect(transport?.env?.GH_TOKEN).toBe(f.environment.ROLE_TRIAGER_TOKEN);
    expect(transport?.args).toContain("https://github.com/owner/repo.git");
    expect(transport?.args).toContain(baseSha);
  });

  it("inspects active local locks without reading GitHub or launching agents", async () => {
    const f = await fixture([]);
    const lock = path.join(f.repo, ".git/agent-pipeline/locks/9");
    await mkdir(lock, { recursive: true });
    await writeFile(
      path.join(lock, "owner.json"),
      JSON.stringify({
        version: 1,
        id: randomUUID(),
        pid: process.pid,
        hostname: hostname(),
        issue: 9,
        workerState: "idle",
        startedAt: new Date().toISOString(),
      }),
    );
    const runner = new RoutingRunner(async (request) => {
      expect(request.command).toBe("git");
      return await f.basicGit(request);
    });
    expect(await f.invoke(["operate", "inspect"], runner)).toMatchObject({
      ok: true,
      data: {
        claimsRead: false,
        lanes: [{ issue: 9, locked: true, recovery: "manager-active" }],
      },
    });
    await expect(
      f.invoke(["operate", "recover", "--issue", "9"], runner),
    ).rejects.toMatchObject({
      outcome: { code: "CONFLICT" },
    });
    expect(await readdir(lock)).toEqual(["owner.json"]);
  });

  it("recovers only an explicitly selected stopped local lock", async () => {
    const f = await fixture(["builder"]);
    const lock = path.join(f.repo, ".git/agent-pipeline/locks/9");
    await mkdir(lock, { recursive: true });
    await writeFile(
      path.join(lock, "owner.json"),
      JSON.stringify({
        version: 1,
        id: randomUUID(),
        pid: 2_147_483_647,
        hostname: hostname(),
        issue: 9,
        workerState: "idle",
        startedAt: new Date().toISOString(),
      }),
    );
    const runner = new RoutingRunner(async (request) => {
      return request.command === "git"
        ? await f.basicGit(request)
        : f.github(request);
    });
    expect(
      await f.invoke(["operate", "recover", "--issue", "9"], runner),
    ).toMatchObject({ ok: true, data: { issue: 9 } });
    expect(await readdir(path.dirname(lock))).toEqual([]);
  });

  it("reports an absent local lock without claiming it was recovered", async () => {
    const f = await fixture([]);
    const runner = new RoutingRunner(async (request) => {
      expect(request.command).toBe("git");
      return await f.basicGit(request);
    });
    expect(
      await f.invoke(["operate", "recover", "--issue", "9"], runner),
    ).toMatchObject({
      ok: true,
      message: "No local lane lock is held; no worker was launched",
      data: { issue: 9, lock: "not-held" },
    });
    expect(await readdir(path.join(f.repo, ".git"))).toEqual([]);
  });

  it("preserves an abandoned lock when the authenticated claim check cannot run", async () => {
    const f = await fixture([]);
    const lock = path.join(f.repo, ".git/agent-pipeline/locks/9");
    await mkdir(lock, { recursive: true });
    await writeFile(
      path.join(lock, "owner.json"),
      JSON.stringify({
        version: 1,
        id: randomUUID(),
        pid: 2_147_483_647,
        hostname: hostname(),
        issue: 9,
        workerState: "idle",
        startedAt: new Date().toISOString(),
      }),
    );
    const runner = new RoutingRunner(async (request) => {
      expect(request.command).toBe("git");
      return await f.basicGit(request);
    });
    await expect(
      f.invoke(["operate", "recover", "--issue", "9"], runner),
    ).rejects.toMatchObject({ outcome: { code: "UNAUTHORIZED" } });
    expect(await readdir(lock)).toEqual(["owner.json"]);
  });

  it("plans opt-in installation without registration, processes or filesystem changes", async () => {
    const f = await fixture([]);
    const runner = new RoutingRunner(() => {
      throw new Error("Dry-run must not spawn native installers");
    });
    const before = await readdir(f.repo);
    const outcome = await f.invoke(
      [
        "integration",
        "install",
        "--runtime",
        "copilot",
        "--scope",
        "project",
        "--dry-run",
      ],
      runner,
    );
    expect(outcome).toMatchObject({
      ok: true,
      data: {
        runtime: "copilot",
        scope: "project",
        dryRun: true,
        changed: true,
      },
    });
    expect(await readdir(f.repo)).toEqual(before);
    expect(await readFile(f.configFile, "utf8")).toContain('"credentials":{}');
    expect(runner.requests).toEqual([]);
  });

  it("rejects pre-cancelled local installation before writing configuration", async () => {
    const f = await fixture([]);
    const controller = new AbortController();
    controller.abort();
    const runner = new RoutingRunner(() => {
      throw new Error("No installer may launch");
    });
    const before = await readdir(f.repo);
    await expect(
      f.invoke(
        [
          "integration",
          "install",
          "--runtime",
          "copilot",
          "--scope",
          "project",
        ],
        runner,
        controller.signal,
      ),
    ).rejects.toMatchObject({
      outcome: { code: "COMMAND_FAILED" },
    });
    expect(await readdir(f.repo)).toEqual(before);
    expect(runner.requests).toEqual([]);
  });
});

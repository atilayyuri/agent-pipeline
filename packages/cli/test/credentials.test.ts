import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { inspect, isDeepStrictEqual } from "node:util";
import { describe, expect, it } from "vitest";
import {
  createWorkerEnvironment,
  redactCredentialText,
  resolveRoleCredential,
  resolveRepositoryCredential,
  validateRoleCredential,
  withRoleCredentials,
} from "../src/credentials.js";
import { OutcomeError } from "../src/outcome.js";
import { FakeProcessRunner, NodeProcessRunner } from "../src/process.js";
import { UserConfigSchema } from "../src/user-config.js";
import { cleanup, result, workspace } from "./helpers.js";

const environment = {
  PATH: process.env.PATH,
  HOME: "/fixture/home",
  GH_TOKEN: "dummy-human-credential",
  GITHUB_TOKEN: "dummy-human-other-credential",
  GH_ENTERPRISE_TOKEN: "dummy-enterprise-credential",
  PIPELINE_BUILDER_TOKEN: "dummy-builder-credential",
  PIPELINE_REVIEWER_TOKEN: "dummy-reviewer-credential",
  UNRELATED_SECRET: "dummy-unrelated-credential",
};

const config = UserConfigSchema.parse({
  schemaVersion: 1,
  orchestrator: "human",
  credentials: {
    builder: { actor: "builder", tokenEnv: "PIPELINE_BUILDER_TOKEN" },
    reviewer: { actor: "@Reviewer", tokenEnv: "PIPELINE_REVIEWER_TOKEN" },
  },
});

describe("role credential isolation", () => {
  it("redacts persisted worker streams as well as their returned tails", async () => {
    const directory = await workspace("credential-file-output");
    try {
      const credential = resolveRoleCredential("builder", config, environment);
      const runner = withRoleCredentials(new NodeProcessRunner(), credential);
      const stdout = path.join(directory, "stdout");
      const stderr = path.join(directory, "stderr");
      const response = await runner.run({
        command: process.execPath,
        args: [
          "-e",
          "process.stdout.write(process.env.PIPELINE_BUILDER_TOKEN);process.stderr.write(process.env.PIPELINE_BUILDER_TOKEN);",
        ],
        env: createWorkerEnvironment(credential),
        outputFiles: { stdout, stderr },
      });
      expect(response).toMatchObject({
        exitCode: 0,
        stdout: "[REDACTED]",
        stderr: "[REDACTED]",
      });
      expect(await readFile(stdout, "utf8")).toBe("[REDACTED]");
      expect(await readFile(stderr, "utf8")).toBe("[REDACTED]");
    } finally {
      await cleanup(directory);
    }
  });

  it("selects repository accounts across real subprocess boundaries without switching the active login", async () => {
    const directory = await workspace("repository-auth-process");
    try {
      const executable = path.join(directory, "gh");
      await writeFile(
        executable,
        `#!${process.execPath}
const args = process.argv.slice(2);
if (args.join(' ') === 'auth token --hostname github.com --user personal') {
  if (process.env.GH_TOKEN || process.env.GITHUB_TOKEN) process.exit(9);
  console.log('dummy-personal-profile-token');
} else if (args.join(' ') === 'api user --include') {
  const login = process.env.GH_TOKEN === 'dummy-personal-profile-token' ? 'personal'
    : process.env.GH_TOKEN === 'dummy-org-profile-token' ? 'organization' : 'unexpected';
  console.log(JSON.stringify({login}));
} else { process.exit(8); }
`,
      );
      await chmod(executable, 0o755);
      const runner = new NodeProcessRunner();
      const config = UserConfigSchema.parse({
        schemaVersion: 1,
        orchestrator: "personal",
        projects: [
          { repository: "personal/repo", authProfile: "personal" },
          { repository: "organization/repo", authProfile: "organization" },
        ],
        authProfiles: {
          personal: {
            mode: "shared-login",
            source: "gh-login",
            actor: "personal",
          },
          organization: {
            mode: "shared-login",
            source: "token-env",
            actor: "organization",
            tokenEnv: "ORG_TOKEN",
          },
        },
      });
      const env = {
        ...environment,
        PATH: directory,
        HOME: directory,
        ORG_TOKEN: "dummy-org-profile-token",
      };
      const [personal, organization] = await Promise.all([
        resolveRepositoryCredential(
          "builder",
          config,
          "personal/repo",
          runner,
          directory,
          env,
        ),
        resolveRepositoryCredential(
          "reviewer",
          config,
          "organization/repo",
          runner,
          directory,
          env,
        ),
      ]);
      await Promise.all([
        validateRoleCredential(runner, personal, directory),
        validateRoleCredential(runner, organization, directory),
      ]);
      expect(createWorkerEnvironment(personal)).not.toHaveProperty("ORG_TOKEN");
      expect(createWorkerEnvironment(organization)).not.toHaveProperty(
        "PIPELINE_SELECTED_LOGIN_TOKEN",
      );
      await expect(
        resolveRepositoryCredential(
          "builder",
          config,
          "unknown/repo",
          runner,
          directory,
          env,
        ),
      ).rejects.toMatchObject({ outcome: { code: "UNAUTHORIZED" } });
    } finally {
      await cleanup(directory);
    }
  });

  it("selects only a repository-bound expected login without ambient tokens or account switching", async () => {
    const scoped = UserConfigSchema.parse({
      schemaVersion: 1,
      orchestrator: "human",
      projects: [
        { repository: "person/project", authProfile: "personal" },
        { repository: "organization/project", authProfile: "organization" },
      ],
      authProfiles: {
        personal: {
          mode: "shared-login",
          actor: "personal-actor",
          source: "gh-login",
        },
        organization: {
          mode: "shared-login",
          actor: "organization-actor",
          source: "token-env",
          tokenEnv: "ORG_TOKEN",
        },
      },
    });
    const runner = new FakeProcessRunner([
      result("dummy-personal-secret\n"),
      result(JSON.stringify({ login: "personal-actor" })),
    ]);
    const credential = await resolveRepositoryCredential(
      "builder",
      scoped,
      "person/project",
      runner,
      "/fixture",
      {
        ...environment,
        ORG_TOKEN: "dummy-organization-secret",
      },
    );
    expect(runner.requests[0]?.args).toEqual([
      "auth",
      "token",
      "--hostname",
      "github.com",
      "--user",
      "personal-actor",
    ]);
    expect(runner.requests[0]?.env).not.toHaveProperty("GH_TOKEN");
    await validateRoleCredential(runner, credential, "/fixture");
    expect(createWorkerEnvironment(credential)).toMatchObject({
      PIPELINE_SELECTED_LOGIN_TOKEN: "dummy-personal-secret",
    });
    expect(createWorkerEnvironment(credential)).not.toHaveProperty("ORG_TOKEN");
    expect(inspect(credential)).not.toContain("dummy-personal-secret");
    const org = await resolveRepositoryCredential(
      "reviewer",
      scoped,
      "organization/project",
      runner,
      "/fixture",
      {
        ...environment,
        ORG_TOKEN: "dummy-organization-secret",
      },
    );
    expect(org.actor).toBe("organization-actor");
    expect(runner.requests).toHaveLength(2);
    await expect(
      resolveRepositoryCredential(
        "builder",
        scoped,
        "other/project",
        runner,
        "/fixture",
        environment,
      ),
    ).rejects.toMatchObject({ outcome: { code: "UNAUTHORIZED" } });
    await expect(
      resolveRepositoryCredential(
        "builder",
        scoped,
        "organization/project",
        runner,
        "/fixture",
        environment,
      ),
    ).rejects.toMatchObject({ outcome: { code: "UNAUTHORIZED" } });
    expect(runner.requests).toHaveLength(2);
  });

  it("fails closed on a selected login mismatch and redacts captured tokens", async () => {
    const scoped = UserConfigSchema.parse({
      schemaVersion: 1,
      orchestrator: "human",
      projects: [{ repository: "person/project", authProfile: "personal" }],
      authProfiles: {
        personal: {
          mode: "shared-login",
          actor: "expected",
          source: "gh-login",
        },
      },
    });
    const runner = new FakeProcessRunner([
      result("dummy-captured-secret\n"),
      result(JSON.stringify({ login: "wrong-account" })),
    ]);
    const credential = await resolveRepositoryCredential(
      "builder",
      scoped,
      "person/project",
      runner,
      "/fixture",
      environment,
    );
    await expect(
      validateRoleCredential(runner, credential, "/fixture"),
    ).rejects.toMatchObject({ outcome: { code: "UNAUTHORIZED" } });
    expect(redactCredentialText("dummy-captured-secret", credential)).toBe(
      "[REDACTED]",
    );
    const unavailable = new FakeProcessRunner([
      { ...result("dummy-captured-secret"), exitCode: 1 },
    ]);
    await expect(
      resolveRepositoryCredential(
        "builder",
        scoped,
        "person/project",
        unavailable,
        "/fixture",
        environment,
      ),
    ).rejects.toMatchObject({ outcome: { code: "UNAUTHORIZED" } });
    expect(unavailable.requests).toHaveLength(1);
  });

  it.each(
    ["insteadOf", "pushInsteadOf"].flatMap((rewrite) =>
      ["global", "local", "command"].map((scope) => ({ rewrite, scope })),
    ),
  )(
    "rejects $scope $rewrite URL rewrites before scoped transport",
    async ({ rewrite, scope }) => {
      const directory = await workspace("credential-url-rewrite");
      try {
        const globalConfig = path.join(directory, "gitconfig");
        const runner = new NodeProcessRunner();
        const env = {
          ...environment,
          HOME: directory,
          GIT_CONFIG_GLOBAL: globalConfig,
        };
        const key = `url.https://human:stored-fixture-password@github.com/.${rewrite}`;
        const value = "https://github.com/";
        const initialized = await runner.run({
          command: "git",
          args: ["init", "--quiet", directory],
          env: { PATH: process.env.PATH },
        });
        expect(initialized.exitCode).toBe(0);
        if (scope !== "command") {
          const configured = await runner.run({
            command: "git",
            args: [
              "config",
              "--file",
              scope === "global"
                ? globalConfig
                : path.join(directory, ".git/config"),
              key,
              value,
            ],
            env: { PATH: process.env.PATH },
          });
          expect(configured.exitCode).toBe(0);
        }
        let caught: unknown;
        try {
          const transport = "https://github.com/owner/repo.git";
          await withRoleCredentials(
            runner,
            resolveRoleCredential("builder", config, env),
          ).run({
            command: "git",
            args: [
              ...(scope === "command" ? ["-c", `${key}=${value}`] : []),
              ...(rewrite === "pushInsteadOf"
                ? ["push", "--dry-run", transport, "HEAD"]
                : ["ls-remote", "--get-url", transport]),
            ],
            githubAuth: true,
            cwd: directory,
            inheritEnv: ["PATH", "HOME", "GIT_CONFIG_GLOBAL"],
          });
        } catch (error) {
          caught = error;
        }
        expect(caught).toMatchObject({ outcome: { code: "UNAUTHORIZED" } });
        expect(inspect(caught)).not.toContain("stored-fixture-password");
      } finally {
        await cleanup(directory);
      }
    },
  );

  it("allows an unrelated Git URL rewrite for explicit HTTPS transport", async () => {
    const directory = await workspace("credential-unrelated-url-rewrite");
    try {
      const globalConfig = path.join(directory, "gitconfig");
      const runner = new NodeProcessRunner();
      const env = {
        ...environment,
        HOME: directory,
        GIT_CONFIG_GLOBAL: globalConfig,
      };
      await expect(
        runner.run({
          command: "git",
          args: ["init", "--quiet", directory],
          env: { PATH: process.env.PATH },
        }),
      ).resolves.toMatchObject({ exitCode: 0 });
      await expect(
        runner.run({
          command: "git",
          args: [
            "config",
            "--file",
            globalConfig,
            "url.git@github-enterprise:basf-global/.insteadOf",
            "git@github.com:basf-global/",
          ],
          env: { PATH: process.env.PATH },
        }),
      ).resolves.toMatchObject({ exitCode: 0 });
      const result = await withRoleCredentials(
        runner,
        resolveRoleCredential("builder", config, env),
      ).run({
        command: "git",
        args: ["ls-remote", "--get-url", "https://github.com/owner/repo.git"],
        githubAuth: true,
        cwd: directory,
        inheritEnv: ["PATH", "HOME", "GIT_CONFIG_GLOBAL"],
      });
      expect(result.exitCode).toBe(0);
      expect(result.stdout.trim()).toBe("https://github.com/owner/repo.git");
    } finally {
      await cleanup(directory);
    }
  });

  it("allows pushInsteadOf when the authenticated operation is not a push", async () => {
    const directory = await workspace("credential-non-push-url-rewrite");
    try {
      const globalConfig = path.join(directory, "gitconfig");
      const runner = new NodeProcessRunner();
      const env = {
        ...environment,
        HOME: directory,
        GIT_CONFIG_GLOBAL: globalConfig,
      };
      await runner.run({
        command: "git",
        args: ["init", "--quiet", directory],
        env: { PATH: process.env.PATH },
      });
      await runner.run({
        command: "git",
        args: [
          "config",
          "--file",
          globalConfig,
          "url.https://mirror.invalid/.pushInsteadOf",
          "https://github.com/",
        ],
        env: { PATH: process.env.PATH },
      });
      const result = await withRoleCredentials(
        runner,
        resolveRoleCredential("builder", config, env),
      ).run({
        command: "git",
        args: ["ls-remote", "--get-url", "https://github.com/owner/repo.git"],
        githubAuth: true,
        cwd: directory,
        inheritEnv: ["PATH", "HOME", "GIT_CONFIG_GLOBAL"],
      });
      expect(result.exitCode).toBe(0);
      expect(result.stdout.trim()).toBe("https://github.com/owner/repo.git");
    } finally {
      await cleanup(directory);
    }
  });

  it.each(["gh", "git"])(
    "does not grant credentials to an unmarked verifier executable named %s",
    async (name) => {
      const directory = await workspace("unmarked-github-auth");
      try {
        const command = path.join(directory, name);
        await writeFile(
          command,
          `#!${process.execPath}\nconsole.log(process.env.GH_TOKEN ? 'credential-exposed' : 'clean');\n`,
          { mode: 0o755 },
        );
        await expect(
          withRoleCredentials(
            new NodeProcessRunner(),
            resolveRoleCredential("builder", config, environment),
          ).run({
            command,
            args: name === "git" ? ["push", "origin"] : ["api", "user"],
          }),
        ).rejects.toMatchObject({ outcome: { code: "UNAUTHORIZED" } });
      } finally {
        await cleanup(directory);
      }
    },
  );

  it("isolates concurrent real GitHub subprocesses from sibling and human tokens", async () => {
    const directory = await workspace("role-credentials");
    const command = path.join(directory, "gh");
    await writeFile(
      command,
      `#!${process.execPath}\n` +
        [
          "const identities = { 'dummy-builder-credential': 'builder', 'dummy-reviewer-credential': 'reviewer', 'dummy-human-credential': 'human' };",
          "setTimeout(() => console.log(JSON.stringify({",
          "  login: identities[process.env.GH_TOKEN] ?? 'missing',",
          "  tokenNames: Object.keys(process.env).filter(name => /TOKEN|SECRET/.test(name)).sort(),",
          "})), 20);",
        ].join("\n"),
      { mode: 0o755 },
    );
    const original = { ...process.env };
    try {
      const results = await Promise.all(
        (["builder", "reviewer"] as const).map(async (role) => {
          const runner = withRoleCredentials(
            new NodeProcessRunner(),
            resolveRoleCredential(role, config, environment),
          );
          const result = await runner.run({
            command,
            args: ["api", "user"],
            githubAuth: true,
            env: environment,
            inheritEnv: ["GH_TOKEN", "GITHUB_TOKEN", "PATH", "HOME"],
          });
          return { role, response: JSON.parse(result.stdout) as unknown };
        }),
      );
      expect(results).toEqual([
        {
          role: "builder",
          response: { login: "builder", tokenNames: ["GH_TOKEN"] },
        },
        {
          role: "reviewer",
          response: { login: "reviewer", tokenNames: ["GH_TOKEN"] },
        },
      ]);
      const verified = await Promise.all(
        (["builder", "reviewer"] as const).map((role) =>
          validateRoleCredential(
            new NodeProcessRunner(),
            resolveRoleCredential(role, config, {
              ...environment,
              PATH: `${directory}${path.delimiter}${environment.PATH ?? ""}`,
            }),
            directory,
          ),
        ),
      );
      expect(verified).toEqual(["builder", "reviewer"]);
      expect(isDeepStrictEqual({ ...process.env }, original)).toBe(true);
    } finally {
      await cleanup(directory);
    }
  });

  it.each([
    undefined,
    UserConfigSchema.parse({ schemaVersion: 1, orchestrator: "human" }),
  ])(
    "requires explicit credentials for a managed worker",
    async (userConfig) => {
      await expect(
        Promise.resolve().then(() =>
          resolveRoleCredential("builder", userConfig, environment),
        ),
      ).rejects.toMatchObject({ outcome: { code: "UNAUTHORIZED" } });
    },
  );

  it.each([undefined, "", " ", "\ninvalid", " invalid "])(
    "fails closed for an unset or malformed role token without ambient fallback",
    async (value) => {
      await expect(
        Promise.resolve().then(() =>
          resolveRoleCredential("builder", config, {
            ...environment,
            PIPELINE_BUILDER_TOKEN: value,
          }),
        ),
      ).rejects.toMatchObject({
        message:
          "Set PIPELINE_BUILDER_TOKEN to the credential for builder before running the builder role; no ambient-token fallback is allowed",
        outcome: { code: "UNAUTHORIZED" },
      });
    },
  );

  it("rejects distinct bindings that resolve to the same credential", () => {
    expect(() =>
      resolveRoleCredential("builder", config, {
        ...environment,
        PIPELINE_REVIEWER_TOKEN: environment.PIPELINE_BUILDER_TOKEN,
      }),
    ).toThrow("supply distinct role credentials");
  });

  it("does not treat an inherited object property as a configured environment variable", () => {
    const inherited: Record<string, string | undefined> = {};
    Object.setPrototypeOf(inherited, {
      PIPELINE_BUILDER_TOKEN: environment.PIPELINE_BUILDER_TOKEN,
    });
    expect(() => resolveRoleCredential("builder", config, inherited)).toThrow(
      "Set PIPELINE_BUILDER_TOKEN",
    );
  });

  it("keeps the credential value opaque at logging boundaries", () => {
    const credential = resolveRoleCredential("builder", config, environment);
    expect(JSON.stringify(credential)).not.toContain(
      environment.PIPELINE_BUILDER_TOKEN,
    );
    expect(inspect(credential, { showHidden: true })).not.toContain(
      environment.PIPELINE_BUILDER_TOKEN,
    );
    expect(Object.isFrozen(credential)).toBe(true);
    expect(() =>
      withRoleCredentials(new FakeProcessRunner(), {
        ...credential,
      }),
    ).toThrow("Resolve an explicit role credential");
  });

  it("reports a network failure during identity verification as retryable, not as a bad credential", async () => {
    const credential = resolveRoleCredential("builder", config, environment);
    const failure = async (stderr: string) => {
      const error: unknown = await validateRoleCredential(
        new FakeProcessRunner(
          Array.from({ length: 3 }, () => result("", 1, stderr)),
        ),
        credential,
        "/repo",
      ).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(OutcomeError);
      return (error as OutcomeError).outcome;
    };
    const network = await failure(
      'Get "https://api.github.com/user": net/http: TLS handshake timeout',
    );
    expect(network).toMatchObject({ code: "TRANSIENT", retryable: true });
    expect(network.data).toEqual({
      detail:
        'Get "https://api.github.com/user": net/http: TLS handshake timeout',
    });
    const rejected = await failure("gh: Bad credentials (HTTP 401)");
    expect(rejected).toMatchObject({ code: "UNAUTHORIZED", retryable: false });
    expect(rejected.message).toContain("PIPELINE_BUILDER_TOKEN");
  });

  it.each([
    'Get "https://api.github.com/user": read tcp 10.0.0.2:65466->140.82.121.6:443: read: connection reset by peer',
    'Get "https://api.github.com/user": dial tcp 140.82.121.6:443: connect: connection refused',
    'Get "https://api.github.com/user": dial tcp: lookup api.github.com: no such host',
    'Get "https://api.github.com/user": dial tcp 140.82.121.6:443: connect: network is unreachable',
    'Get "https://api.github.com/user": unexpected EOF',
    'Get "https://api.github.com/user": write tcp 10.0.0.2:65466->140.82.121.6:443: write: broken pipe',
    "error connecting to api.github.com\ncheck your internet connection or https://githubstatus.com",
  ])(
    "reports the network failure %j during identity verification as retryable",
    async (stderr) => {
      const error: unknown = await validateRoleCredential(
        new FakeProcessRunner(
          Array.from({ length: 3 }, () => result("", 1, stderr)),
        ),
        resolveRoleCredential("builder", config, environment),
        "/repo",
      ).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(OutcomeError);
      expect((error as OutcomeError).outcome).toMatchObject({
        code: "TRANSIENT",
        retryable: true,
        data: { detail: stderr },
      });
    },
  );

  it("verifies the expected GitHub actor case-insensitively with the assigned token", async () => {
    const runner = new FakeProcessRunner([result('{"login":"REVIEWER"}')]);
    const credential = resolveRoleCredential("reviewer", config, environment);
    await expect(
      validateRoleCredential(runner, credential, "/repo"),
    ).resolves.toBe("REVIEWER");
    expect(runner.requests).toHaveLength(1);
    expect(runner.requests[0]).toMatchObject({
      command: "gh",
      args: ["api", "user", "--include"],
      githubAuth: true,
      cwd: "/repo",
      inheritEnv: [],
      env: {
        GH_TOKEN: environment.PIPELINE_REVIEWER_TOKEN,
        HOME: "/fixture/home",
      },
    });
    expect(runner.requests[0]?.env?.GITHUB_TOKEN).toBeUndefined();
  });

  it("retries transient credential checks without changing the selected token", async () => {
    const runner = new FakeProcessRunner([
      result("", 1, "TLS handshake timeout"),
      result("", 1, "connection reset"),
      result('{"login":"builder"}'),
    ]);
    await expect(
      validateRoleCredential(
        runner,
        resolveRoleCredential("builder", config, environment),
        "/repo",
      ),
    ).resolves.toBe("builder");
    expect(runner.requests).toHaveLength(3);
    expect(
      runner.requests.every(
        (request) =>
          request.env?.GH_TOKEN === environment.PIPELINE_BUILDER_TOKEN,
      ),
    ).toBe(true);
  });

  it("rejects an actor mismatch before trusting the role identity", async () => {
    const runner = new FakeProcessRunner([result('{"login":"human"}')]);
    await expect(
      validateRoleCredential(
        runner,
        resolveRoleCredential("builder", config, environment),
      ),
    ).rejects.toMatchObject({
      message:
        "The builder credential authenticated as human, not configured actor builder; correct PIPELINE_BUILDER_TOKEN",
      outcome: { code: "UNAUTHORIZED" },
    });
  });

  it.each(["not-json", "{}", '{"login":42}', '{"login":""}'])(
    "rejects malformed identity response %s",
    async (response) => {
      await expect(
        validateRoleCredential(
          new FakeProcessRunner([result(response)]),
          resolveRoleCredential("builder", config, environment),
        ),
      ).rejects.toMatchObject({ outcome: { code: "MALFORMED" } });
    },
  );

  it("provides only the role token and documented runtime/model configuration to workers", async () => {
    const credential = resolveRoleCredential("builder", config, environment);
    const workerEnv = createWorkerEnvironment(credential, {
      ...environment,
      AGENT_PIPELINE_CONFIG_HOME: "/fixture/pipeline-config",
      CLAUDE_CODE_OAUTH_TOKEN: "dummy-claude-service-auth",
      COPILOT_GITHUB_TOKEN: "dummy-human-copilot-token",
      COPILOT_TASK_WAIT_TIMEOUT_SECONDS: "960",
      NODE_OPTIONS: "--require /untrusted/hook.js",
      GIT_CONFIG_GLOBAL: "/human/gitconfig",
      SSH_AUTH_SOCK: "/human/ssh",
    });
    expect(workerEnv).toMatchObject({
      AGENT_PIPELINE_ROLE: "builder",
      AGENT_PIPELINE_CONFIG_HOME: "/fixture/pipeline-config",
      PIPELINE_BUILDER_TOKEN: environment.PIPELINE_BUILDER_TOKEN,
      CLAUDE_CODE_OAUTH_TOKEN: "dummy-claude-service-auth",
      COPILOT_TASK_WAIT_TIMEOUT_SECONDS: "960",
      HOME: "/fixture/home",
    });
    expect(
      Object.keys(workerEnv).filter((name) =>
        /GITHUB|PIPELINE_.*TOKEN|^GH_/.test(name),
      ),
    ).toEqual(["PIPELINE_BUILDER_TOKEN"]);
    for (const name of [
      "NODE_OPTIONS",
      "UNRELATED_SECRET",
      "GIT_CONFIG_GLOBAL",
      "SSH_AUTH_SOCK",
    ]) {
      expect(workerEnv[name]).toBeUndefined();
    }
    const response = await new NodeProcessRunner().run({
      command: process.execPath,
      args: [
        "-e",
        "console.log(JSON.stringify({role:process.env.AGENT_PIPELINE_ROLE, github:!!process.env.GH_TOKEN, sibling:!!process.env.PIPELINE_REVIEWER_TOKEN, service:!!process.env.CLAUDE_CODE_OAUTH_TOKEN}))",
      ],
      env: workerEnv,
    });
    expect(JSON.parse(response.stdout)).toEqual({
      role: "builder",
      github: false,
      sibling: false,
      service: true,
    });
  });

  it("does not inject the role token into the agent service authentication", async () => {
    const credential = resolveRoleCredential("builder", config, environment);
    const base = new FakeProcessRunner([result("ready")]);
    await withRoleCredentials(base, credential).run({
      command: "copilot",
      env: {
        ...createWorkerEnvironment(credential),
        AGENT_PIPELINE_ISSUE: "42",
        AGENT_PIPELINE_LANE_NONCE: "lane-nonce",
        AGENT_PIPELINE_WORKTREE: "/worktrees/lane",
        AGENT_PIPELINE_BUNDLE_ROOT: "/bundle",
        COPILOT_TASK_WAIT_TIMEOUT_SECONDS: "1260",
      },
      inheritEnv: ["GH_TOKEN", "GITHUB_TOKEN", "COPILOT_GITHUB_TOKEN"],
    });
    expect(base.requests[0]?.env).toMatchObject({
      AGENT_PIPELINE_ROLE: "builder",
      AGENT_PIPELINE_ISSUE: "42",
      AGENT_PIPELINE_LANE_NONCE: "lane-nonce",
      AGENT_PIPELINE_WORKTREE: "/worktrees/lane",
      AGENT_PIPELINE_BUNDLE_ROOT: "/bundle",
      COPILOT_TASK_WAIT_TIMEOUT_SECONDS: "1260",
      PIPELINE_BUILDER_TOKEN: environment.PIPELINE_BUILDER_TOKEN,
    });
    expect(base.requests[0]?.env?.GH_TOKEN).toBeUndefined();
    expect(base.requests[0]?.env?.GITHUB_TOKEN).toBeUndefined();
    expect(base.requests[0]?.env?.COPILOT_GITHUB_TOKEN).toBeUndefined();
  });

  it("preserves explicit immutable-review paths in real worker processes", async () => {
    const directory = await workspace("review-worker-environment");
    try {
      const patch = path.join(directory, "review.patch");
      await writeFile(patch, "immutable review patch\n");
      const credential = resolveRoleCredential("reviewer", config, environment);
      const response = await withRoleCredentials(
        new NodeProcessRunner(),
        credential,
      ).run({
        command: process.execPath,
        args: [
          "-e",
          "process.stdout.write(require('node:fs').readFileSync(process.env.AGENT_PIPELINE_REVIEW_DIFF, 'utf8'));",
        ],
        env: {
          ...createWorkerEnvironment(credential),
          AGENT_PIPELINE_REVIEW_DIRECTORY: directory,
          AGENT_PIPELINE_REVIEW_DIFF: patch,
        },
      });
      expect(response.exitCode, response.stderr).toBe(0);
      expect(response.stdout).toBe("immutable review patch\n");
    } finally {
      await cleanup(directory);
    }
  });

  it.each([
    { name: "AGENT_PIPELINE_PR", value: "54", ambient: "999" },
    {
      name: "AGENT_PIPELINE_CHANGED_FILES",
      value: '["src/change.ts"]',
      ambient: '["untrusted.ts"]',
    },
    { name: "CLAUDE_CODE_DISABLE_AUTO_MEMORY", value: "1", ambient: "0" },
  ])(
    "preserves explicit $name without inheriting an ambient value",
    async ({ name, value, ambient }) => {
      const credential = resolveRoleCredential("reviewer", config, {
        ...environment,
        [name]: ambient,
      });
      const runner = withRoleCredentials(new NodeProcessRunner(), credential);
      const workerEnv = createWorkerEnvironment(credential);
      expect(workerEnv[name]).toBeUndefined();
      const responses = await Promise.all(
        [undefined, value].map((explicitValue) =>
          runner.run({
            command: process.execPath,
            args: [
              "-e",
              "process.stdout.write(process.env[process.argv[1]] ?? 'absent')",
              name,
            ],
            env: {
              ...workerEnv,
              ...(explicitValue === undefined ? {} : { [name]: explicitValue }),
            },
            inheritEnv: [name],
          }),
        ),
      );
      expect(responses.map((response) => response.stdout)).toEqual([
        "absent",
        value,
      ]);
    },
  );

  it("redacts exact known token strings without discarding diagnostics", async () => {
    const credential = resolveRoleCredential("builder", config, environment);
    const base = new FakeProcessRunner([
      result(
        `stdout ${environment.PIPELINE_BUILDER_TOKEN}`,
        1,
        `HTTP 403 forbidden: ${environment.PIPELINE_BUILDER_TOKEN}; sibling=${environment.PIPELINE_REVIEWER_TOKEN}; human=${environment.GH_TOKEN}; request-id=abc`,
      ),
    ]);
    const response = await withRoleCredentials(base, credential).run({
      command: "gh",
      args: ["api", "user"],
      githubAuth: true,
    });
    expect(response.stdout).toBe("stdout [REDACTED]");
    expect(response.stderr).toBe(
      "HTTP 403 forbidden: [REDACTED]; sibling=[REDACTED]; human=[REDACTED]; request-id=abc",
    );
    expect(redactCredentialText("unrelated diagnostics stay", credential)).toBe(
      "unrelated diagnostics stay",
    );
  });

  it("redacts exception messages and outcome data while preserving the outcome", async () => {
    const base = new FakeProcessRunner([
      () => {
        throw new OutcomeError(
          "TRANSIENT",
          `upstream unavailable ${environment.PIPELINE_BUILDER_TOKEN}`,
          { detail: `request 123 ${environment.PIPELINE_REVIEWER_TOKEN}` },
        );
      },
    ]);
    await expect(
      withRoleCredentials(
        base,
        resolveRoleCredential("builder", config, environment),
      ).run({ command: "gh", githubAuth: true }),
    ).rejects.toMatchObject({
      outcome: {
        code: "TRANSIENT",
        ok: false,
        retryable: true,
        message: "upstream unavailable [REDACTED]",
        data: { detail: "request 123 [REDACTED]" },
      },
    });
  });

  it("redacts real identity command stderr while preserving actionable diagnostics", async () => {
    const directory = await workspace("credential-diagnostics");
    try {
      await writeFile(
        path.join(directory, "gh"),
        `#!${process.execPath}\nprocess.stderr.write('HTTP 403 forbidden token=' + process.env.GH_TOKEN + '; request-id=abc'); process.exitCode = 1;\n`,
        { mode: 0o755 },
      );
      await expect(
        validateRoleCredential(
          new NodeProcessRunner(),
          resolveRoleCredential("builder", config, {
            ...environment,
            PATH: `${directory}${path.delimiter}${environment.PATH ?? ""}`,
          }),
          directory,
        ),
      ).rejects.toMatchObject({
        outcome: {
          code: "UNAUTHORIZED",
          data: {
            detail: "HTTP 403 forbidden token=[REDACTED]; request-id=abc",
          },
        },
      });
    } finally {
      await cleanup(directory);
    }
  });

  it("redacts newly supplied model authentication without hiding ordinary errors", async () => {
    const credential = resolveRoleCredential("builder", config, environment);
    const workerEnv = createWorkerEnvironment(credential, {
      ...environment,
      CLAUDE_CODE_OAUTH_TOKEN: "dummy-private-service-token",
    });
    const base = new FakeProcessRunner([
      () => {
        throw new Error("service unavailable: dummy-private-service-token");
      },
    ]);
    await expect(
      withRoleCredentials(base, credential).run({
        command: "claude",
        env: workerEnv,
      }),
    ).rejects.toThrow("service unavailable: [REDACTED]");
  });

  it("does not permit role reassignment of an already scoped runner", () => {
    const base = new FakeProcessRunner();
    const builder = resolveRoleCredential("builder", config, environment);
    const runner = withRoleCredentials(base, builder);
    expect(withRoleCredentials(runner, builder)).toBe(runner);
    expect(() =>
      withRoleCredentials(
        runner,
        resolveRoleCredential("reviewer", config, environment),
      ),
    ).toThrow("Cannot reassign");
  });

  it("runs local commit hooks without exposing any GitHub role credentials", async () => {
    const directory = await workspace("local-git-credential-isolation");
    try {
      const base = new NodeProcessRunner();
      const initialized = await base.run({
        command: "git",
        args: ["init", "--quiet"],
        cwd: directory,
        inheritEnv: ["PATH"],
      });
      expect(initialized.exitCode).toBe(0);
      const hookResult = path.join(directory, ".git", "hook-environment.json");
      await writeFile(
        path.join(directory, ".git", "hooks", "pre-commit"),
        `#!${process.execPath}\nimport { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(hookResult)}, JSON.stringify({ role: process.env.AGENT_PIPELINE_ROLE, tokenNames: Object.keys(process.env).filter(name => /TOKEN|SECRET/.test(name)) }));\n`,
        { mode: 0o755 },
      );
      await writeFile(path.join(directory, "tracked.txt"), "fixture\n");
      const scoped = withRoleCredentials(
        base,
        resolveRoleCredential("builder", config, environment),
      );
      const staged = await scoped.run({
        command: "git",
        args: ["add", "tracked.txt"],
        cwd: directory,
        inheritEnv: ["PATH"],
        env: environment,
      });
      expect(staged.exitCode).toBe(0);
      const committed = await scoped.run({
        command: "git",
        args: [
          "-c",
          "user.name=Fixture",
          "-c",
          "user.email=fixture@example.invalid",
          "-c",
          "commit.gpgsign=false",
          "commit",
          "-m",
          "Fixture commit",
        ],
        cwd: directory,
        inheritEnv: ["PATH"],
        env: environment,
      });
      expect(committed.exitCode, committed.stderr).toBe(0);
      expect(JSON.parse(await readFile(hookResult, "utf8"))).toEqual({
        role: "builder",
        tokenNames: [],
      });
    } finally {
      await cleanup(directory);
    }
  });

  it("preserves globally configured transport hooks without claiming they are sandboxed", async () => {
    const directory = await workspace("transport-hook-trust");
    try {
      const hooks = path.join(directory, "hooks");
      const source = path.join(directory, "source");
      const target = path.join(directory, "target.git");
      const globalConfig = path.join(directory, "gitconfig");
      const observation = path.join(directory, "hook-observation.json");
      await mkdir(hooks);
      await writeFile(
        globalConfig,
        `[user]\nname = Fixture\nemail = fixture@example.invalid\n[core]\nhooksPath = ${JSON.stringify(hooks)}\n`,
      );
      await writeFile(
        path.join(hooks, "pre-push"),
        `#!${process.execPath}\nimport { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(observation)}, JSON.stringify({ ran: true, transportCredentialAvailable: Boolean(process.env.GH_TOKEN) }));\n`,
        { mode: 0o755 },
      );
      const base = new NodeProcessRunner();
      for (const args of [
        ["init", "--quiet", source],
        ["init", "--quiet", "--bare", target],
      ]) {
        const initialized = await base.run({
          command: "git",
          args,
          cwd: directory,
          inheritEnv: ["PATH"],
        });
        expect(initialized.exitCode).toBe(0);
      }
      await writeFile(path.join(source, "tracked.txt"), "fixture\n");
      const sourceEnvironment = {
        ...environment,
        GIT_CONFIG_GLOBAL: globalConfig,
      };
      const scoped = withRoleCredentials(
        base,
        resolveRoleCredential("builder", config, sourceEnvironment),
      );
      for (const args of [
        ["add", "tracked.txt"],
        ["-c", "commit.gpgsign=false", "commit", "-m", "Fixture commit"],
      ]) {
        const prepared = await scoped.run({
          command: "git",
          args,
          cwd: source,
          env: sourceEnvironment,
        });
        expect(prepared.exitCode, prepared.stderr).toBe(0);
      }
      const pushed = await scoped.run({
        command: "git",
        args: ["push", target, "HEAD:refs/heads/main"],
        githubAuth: true,
        cwd: source,
        env: sourceEnvironment,
      });
      expect(pushed.exitCode, pushed.stderr).toBe(0);
      expect(JSON.parse(await readFile(observation, "utf8"))).toEqual({
        ran: true,
        transportCredentialAvailable: true,
      });
    } finally {
      await cleanup(directory);
    }
  });

  it("uses the role credential for real Git credential helpers without changing global login", async () => {
    const directory = await workspace("git-role-credential");
    try {
      const transportDirectory = path.join(directory, "transport");
      await mkdir(transportDirectory);
      const transport = path.join(transportDirectory, "git");
      await writeFile(
        transport,
        `#!${process.execPath}\n` +
          [
            "import { spawnSync } from 'node:child_process';",
            "const args = process.argv[2] === 'config' ? process.argv.slice(2) : process.argv[2] === 'fetch' ? ['config', '--get-urlmatch', 'http.extraHeader', 'https://github.com/owner/repo/info/refs'] : ['credential', 'fill'];",
            "const host = process.argv.includes('--foreign-credentials') ? 'example.com' : 'github.com';",
            "const result = spawnSync('git', args, { encoding: 'utf8', input: 'protocol=https\\nhost=' + host + '\\npath=owner/repo/\\n\\n' });",
            "process.stdout.write(result.stdout ?? '');",
            "process.stderr.write(result.stderr ?? '');",
            "process.exitCode = result.status ?? 1;",
          ].join("\n"),
        { mode: 0o755 },
      );
      await writeFile(
        path.join(directory, "gh"),
        `#!${process.execPath}\n` +
          "process.stdin.resume(); process.stdin.on('end', () => console.log('username=builder\\npassword=' + process.env.GH_TOKEN));\n",
        { mode: 0o755 },
      );
      const base = new NodeProcessRunner();
      const gitEnv = {
        ...environment,
        PATH: `${directory}${path.delimiter}${process.env.PATH ?? ""}`,
        GIT_CONFIG_GLOBAL: path.join(directory, "global-gitconfig"),
      };
      for (const [key, value] of [
        [
          "credential.https://github.com/owner/repo/.helper",
          "!printf 'username=global-human\\npassword=dummy-human-credential\\n'",
        ],
        [
          "http.https://github.com/owner/repo/info/refs.extraHeader",
          "Authorization: token dummy-human-credential",
        ],
      ]) {
        const configuredGlobal = await base.run({
          command: "git",
          args: ["config", "--file", gitEnv.GIT_CONFIG_GLOBAL, key!, value!],
          cwd: directory,
          env: { PATH: gitEnv.PATH },
        });
        expect(configuredGlobal.exitCode).toBe(0);
      }
      const initialized = await base.run({
        command: "git",
        args: ["init", "--quiet"],
        cwd: directory,
        env: { PATH: gitEnv.PATH },
      });
      expect(initialized.exitCode).toBe(0);
      const configured = await base.run({
        command: "git",
        args: [
          "config",
          "credential.helper",
          "!f() { echo username=human; echo password=dummy-human-credential; }; f",
        ],
        cwd: directory,
        env: { PATH: gitEnv.PATH },
      });
      expect(configured.exitCode).toBe(0);
      for (const key of [
        "credential.https://github.com/owner.helper",
        "credential.https://github.com/owner/repo/.helper",
        "credential.https://example.com/owner/repo/.helper",
      ]) {
        const specific = await base.run({
          command: "git",
          args: [
            "config",
            key,
            "!printf 'username=human\\npassword=dummy-human-credential\\n'",
          ],
          cwd: directory,
          env: { PATH: gitEnv.PATH },
        });
        expect(specific.exitCode).toBe(0);
      }
      const header = await base.run({
        command: "git",
        args: [
          "config",
          "http.https://github.com/.extraHeader",
          "Authorization: token dummy-human-credential",
        ],
        cwd: directory,
        env: { PATH: gitEnv.PATH },
      });
      expect(header.exitCode).toBe(0);
      const pathHeader = await base.run({
        command: "git",
        args: [
          "config",
          "http.https://github.com/owner/repo.extraHeader",
          "Authorization: token dummy-human-credential",
        ],
        cwd: directory,
        env: { PATH: gitEnv.PATH },
      });
      expect(pathHeader.exitCode).toBe(0);
      const slashHeader = await base.run({
        command: "git",
        args: [
          "config",
          "http.https://github.com/owner/repo/.extraHeader",
          "Authorization: token dummy-human-credential",
        ],
        cwd: directory,
        env: { PATH: gitEnv.PATH },
      });
      expect(slashHeader.exitCode).toBe(0);
      const endpointHeader = await base.run({
        command: "git",
        args: [
          "config",
          "http.https://github.com/owner/repo/info/.extraHeader",
          "Authorization: token dummy-human-credential",
        ],
        cwd: directory,
        env: { PATH: gitEnv.PATH },
      });
      expect(endpointHeader.exitCode).toBe(0);
      const scoped = withRoleCredentials(
        base,
        resolveRoleCredential("builder", config, gitEnv),
      );
      const response = await scoped.run({
        command: transport,
        args: ["ls-remote", "https://github.com/owner/repo"],
        githubAuth: true,
        cwd: directory,
        input: "protocol=https\nhost=github.com\n\n",
        inheritEnv: [
          "PATH",
          "HOME",
          "GH_TOKEN",
          "GITHUB_TOKEN",
          "GIT_CONFIG_GLOBAL",
        ],
      });
      expect(response.exitCode).toBe(0);
      expect(response.stdout).toContain("username=builder");
      expect(response.stdout).toContain("password=[REDACTED]");
      expect(response.stdout).not.toContain("username=human");
      const scopedHeader = await scoped.run({
        command: transport,
        args: ["fetch", "https://github.com/owner/repo"],
        githubAuth: true,
        cwd: directory,
        inheritEnv: ["PATH", "HOME", "GIT_CONFIG_GLOBAL"],
      });
      expect(scopedHeader.stdout.trim()).toBe("");
      const foreign = await scoped.run({
        command: transport,
        args: [
          "ls-remote",
          "https://github.com/owner/repo",
          "--foreign-credentials",
        ],
        githubAuth: true,
        cwd: directory,
        inheritEnv: ["PATH", "HOME", "GIT_CONFIG_GLOBAL"],
      });
      expect(foreign.exitCode).not.toBe(0);
      expect(foreign.stdout).not.toContain("username=");
      const unchanged = await base.run({
        command: "git",
        args: ["config", "--get", "credential.helper"],
        cwd: directory,
        env: { PATH: gitEnv.PATH },
      });
      expect(unchanged.stdout).toContain("username=human");
    } finally {
      await cleanup(directory);
    }
  });

  it.each([
    ["fetch", "origin", "main"],
    ["push", "origin", "HEAD:main"],
    ["ls-remote", "origin"],
    [
      "-C",
      "/repo",
      "-c",
      "credential.helper=",
      "-c",
      "credential.helper=!gh auth git-credential",
      "push",
      "origin",
    ],
    ["--git-dir=/repo/.git", "--no-pager", "fetch", "origin"],
    ["-C/repo", "-ccredential.helper=", "ls-remote", "origin"],
  ])(
    "scopes only Git transport operations after global options: %s",
    async (...args) => {
      const base = new FakeProcessRunner([result("", 1), result()]);
      await withRoleCredentials(
        base,
        resolveRoleCredential("builder", config, environment),
      ).run({ command: "git", args, env: environment, githubAuth: true });
      expect(base.requests).toHaveLength(2);
      expect(base.requests[0]?.env?.GH_TOKEN).toBeUndefined();
      expect(base.requests[0]?.githubAuth).not.toBe(true);
      expect(base.requests[0]?.args).toContain("--name-only");
      expect(base.requests[0]?.args).toContain("--null");
      expect(base.requests[1]?.env?.GH_TOKEN).toBe(
        environment.PIPELINE_BUILDER_TOKEN,
      );
      expect(base.requests[1]?.env?.GIT_CONFIG_GLOBAL).toBeUndefined();
      expect(base.requests[1]?.env?.GIT_CONFIG_NOSYSTEM).toBeUndefined();
      expect(base.requests[1]?.env?.GITHUB_TOKEN).toBeUndefined();
    },
  );

  it.each([
    [
      "production push",
      [
        "push",
        "--porcelain",
        "https://github.com/atilayyuri/agent-pipeline.git",
        "abc123:refs/heads/pilot",
      ],
      [] as string[],
    ],
    [
      "immutable review fetch",
      [
        "--git-dir",
        "/repo/objects.git",
        "fetch",
        "--no-tags",
        "--no-write-fetch-head",
        "https://github.com/atilayyuri/agent-pipeline.git",
        "abc123",
      ],
      ["--git-dir", "/repo/objects.git"],
    ],
  ])(
    "allows an unrelated URL rewrite for the %s argument shape",
    async (_name, args, configPrefix) => {
      const rewriteKey = "url.git@github-enterprise:basf-global/.insteadof";
      const base = new FakeProcessRunner([
        result(`${rewriteKey}\0`),
        result(`${rewriteKey}\ngit@github.com:basf-global/\0`),
        result(),
      ]);
      await withRoleCredentials(
        base,
        resolveRoleCredential("builder", config, environment),
      ).run({ command: "git", args, env: environment, githubAuth: true });
      expect(base.requests).toHaveLength(3);
      expect(base.requests[0]?.args?.slice(0, configPrefix.length)).toEqual(
        configPrefix,
      );
      expect(base.requests[1]?.args?.slice(0, configPrefix.length)).toEqual(
        configPrefix,
      );
      expect(base.requests[2]?.env?.GH_TOKEN).toBe(
        environment.PIPELINE_BUILDER_TOKEN,
      );
    },
  );

  it.each([
    {
      command: "git",
      args: ["read-tree", "HEAD"],
      githubAuth: false,
      indexAllowed: true,
    },
    {
      command: "git",
      args: ["add", "--all"],
      githubAuth: false,
      indexAllowed: true,
    },
    {
      command: "git",
      args: ["write-tree"],
      githubAuth: false,
      indexAllowed: true,
    },
    {
      command: "git",
      args: ["config", "--list"],
      githubAuth: false,
      indexAllowed: false,
    },
    {
      command: "git",
      args: ["fetch", "origin"],
      githubAuth: true,
      indexAllowed: false,
    },
    {
      command: "gh",
      args: ["api", "user"],
      githubAuth: true,
      indexAllowed: false,
    },
    {
      command: "node",
      args: ["verification.js"],
      githubAuth: false,
      indexAllowed: false,
    },
  ])(
    "forwards an explicit snapshot index only to snapshot Git operations: $command $args",
    async ({ command, args, githubAuth, indexAllowed }) => {
      const base = new FakeProcessRunner(
        command === "git" && githubAuth
          ? [result("", 1), result()]
          : [result()],
      );
      const index = "/fixture/repo/.git/agent-pipeline-sync-index";
      await withRoleCredentials(
        base,
        resolveRoleCredential("builder", config, environment),
      ).run({
        command,
        args,
        githubAuth,
        env: { GIT_INDEX_FILE: index },
      });
      expect(base.requests.at(-1)?.env?.GIT_INDEX_FILE).toBe(
        indexAllowed ? index : undefined,
      );
      if (githubAuth) {
        expect(base.requests[0]?.env?.GIT_INDEX_FILE).toBeUndefined();
      } else {
        expect(base.requests[0]?.env?.GH_TOKEN).toBeUndefined();
        expect(base.requests[0]?.env?.PIPELINE_BUILDER_TOKEN).toBeUndefined();
      }
    },
  );

  it.each(["add", "commit", "diff", "status", "config", "show"])(
    "keeps normal local author configuration without role credentials for git %s",
    async (verb) => {
      const base = new FakeProcessRunner([result()]);
      const source = {
        ...environment,
        GIT_CONFIG_GLOBAL: "/fixture/author-config",
        GIT_INDEX_FILE: "/fixture/ambient-index",
      };
      await withRoleCredentials(
        base,
        resolveRoleCredential("builder", config, source),
      ).run({
        command: "git",
        args: ["-c", "user.name=Fixture", verb],
        inheritEnv: [
          "GIT_CONFIG_GLOBAL",
          "GIT_INDEX_FILE",
          "GH_TOKEN",
          "GITHUB_TOKEN",
        ],
        env: createWorkerEnvironment(
          resolveRoleCredential("builder", config, source),
        ),
      });
      const env = base.requests[0]?.env ?? {};
      expect(
        Object.keys(env).filter((name) => /TOKEN|SECRET/.test(name)),
      ).toEqual([]);
      expect(env.GIT_CONFIG_GLOBAL).toBe("/fixture/author-config");
      expect(env.GIT_INDEX_FILE).toBeUndefined();
      expect(env.GIT_CONFIG_COUNT).toBeUndefined();
      expect(env.AGENT_PIPELINE_ROLE).toBe("builder");
    },
  );

  it.each(["git", "node"])(
    "does not allow the GitHub-auth marker to grant credentials to local %s operations",
    async (command) => {
      const base = new FakeProcessRunner([result()]);
      await expect(
        withRoleCredentials(
          base,
          resolveRoleCredential("builder", config, environment),
        ).run({
          command,
          args: command === "git" ? ["commit"] : ["verification.js"],
          githubAuth: true,
        }),
      ).rejects.toMatchObject({ outcome: { code: "UNAUTHORIZED" } });
      expect(base.requests).toEqual([]);
    },
  );

  it.each([
    {
      name: "unreadable configuration",
      response: result("", 128, "do-not-log-configuration-content"),
      code: "GIT_FAILURE",
    },
    {
      name: "malformed key metadata",
      response: result("credential.helper\n"),
      code: "MALFORMED",
    },
    {
      name: "a credential embedded in a URL key",
      response: result(
        "credential.https://user:dummy-stored-password@github.com.helper\0",
      ),
      code: "UNAUTHORIZED",
    },
  ])("stops before transport on $name", async ({ response, code }) => {
    const base = new FakeProcessRunner([response]);
    try {
      await withRoleCredentials(
        base,
        resolveRoleCredential("builder", config, environment),
      ).run({
        command: "git",
        args: ["push", "https://github.com/owner/repo.git"],
        githubAuth: true,
      });
      expect.unreachable("Unsafe authentication inspection must fail");
    } catch (error) {
      expect(error).toMatchObject({ outcome: { code } });
      expect(JSON.stringify(error)).not.toContain("dummy-stored-password");
      expect(JSON.stringify(error)).not.toContain(
        "do-not-log-configuration-content",
      );
    }
    expect(base.requests).toHaveLength(1);
    expect(base.requests[0]?.env?.GH_TOKEN).toBeUndefined();
  });

  it("preserves cancellation and reports only the transport PID during configuration inspection", async () => {
    const controller = new AbortController();
    const pids: number[] = [];
    const base = new FakeProcessRunner([
      (request) => {
        expect(request.signal).toBe(controller.signal);
        expect(request.onSpawn).toBeUndefined();
        expect(request.input).toBeUndefined();
        return result("", 1);
      },
      (request) => {
        expect(request.signal).toBe(controller.signal);
        expect(request.timeoutMs).toBeLessThanOrEqual(1_000);
        request.onSpawn?.(123);
        return result();
      },
    ]);
    await withRoleCredentials(
      base,
      resolveRoleCredential("builder", config, environment),
    ).run({
      command: "git",
      args: ["push", "https://github.com/owner/repo.git"],
      githubAuth: true,
      timeoutMs: 1_000,
      signal: controller.signal,
      onSpawn(pid) {
        pids.push(pid);
      },
    });
    expect(pids).toEqual([123]);
  });
});

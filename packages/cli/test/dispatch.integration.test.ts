import { spawnSync } from "node:child_process";
import { chmod, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { cleanup, workspace } from "./helpers.js";

const directories: string[] = [];
const entrypoint = path.resolve("test/fixtures/dispatch-main.mjs");
beforeAll(() => {
  const built = spawnSync(
    process.execPath,
    [
      path.resolve("node_modules/typescript/bin/tsc"),
      "-p",
      "tsconfig.build.json",
    ],
    { cwd: process.cwd(), encoding: "utf8" },
  );
  if (built.status !== 0) throw new Error(built.stdout || built.stderr);
}, 120_000);
afterEach(async () => {
  await Promise.all(directories.splice(0).map(cleanup));
});

async function fixture() {
  const root = await workspace("compiled-dispatch");
  directories.push(root);
  const home = path.join(root, "home");
  const repo = path.join(root, "repo");
  const tools = path.join(root, "tools");
  const config = path.join(home, "pipeline");
  await Promise.all([
    mkdir(config, { recursive: true }),
    mkdir(repo),
    mkdir(tools),
  ]);
  for (const name of ["git", "gh", "claude", "copilot"]) {
    const target = path.join(tools, name);
    await writeFile(
      target,
      await readFile(path.resolve("test/fixtures/dispatch-tool.mjs")),
    );
    await chmod(target, 0o755);
  }
  const environment: Record<string, string> = {
    HOME: home,
    PATH: `${tools}${path.delimiter}${process.env.PATH ?? ""}`,
    AGENT_PIPELINE_CONFIG_HOME: config,
    GH_TOKEN: "compiled-human-fixture-secret",
    TRIAGER_FIXTURE_TOKEN: "compiled-triager-fixture-secret",
    BUILDER_FIXTURE_TOKEN: "compiled-builder-fixture-secret",
    ANTHROPIC_API_KEY: "compiled-model-fixture-secret",
  };
  const invoke = (...args: string[]) => {
    const process = spawnSync(
      globalThis.process.execPath,
      [entrypoint, ...args],
      {
        cwd: repo,
        env: environment,
        encoding: "utf8",
        timeout: 30_000,
      },
    );
    if (process.error) throw process.error;
    expect(process.stderr).toBe("");
    return {
      status: process.status,
      outcome: JSON.parse(process.stdout) as Record<string, unknown>,
    };
  };
  const calls = async (): Promise<Array<Record<string, unknown>>> => {
    try {
      return (await readFile(path.join(home, "calls.jsonl"), "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT")
        return [];
      throw error;
    }
  };
  return { home, repo, config, environment, invoke, calls };
}

describe("compiled dispatch process boundary", () => {
  it("uses a strict repository profile's operator for roleless inspection", async () => {
    const f = await fixture();
    f.environment.PROFILE_OPERATOR_TOKEN = "compiled-profile-operator-secret";
    await writeFile(
      path.join(f.config, "config.yml"),
      JSON.stringify({
        schemaVersion: 1,
        orchestrator: "human",
        projects: [{ repository: "owner/repo", authProfile: "work" }],
        authProfiles: {
          work: {
            mode: "strict",
            credentials: {
              operator: { actor: "human", tokenEnv: "PROFILE_OPERATOR_TOKEN" },
            },
          },
        },
      }),
    );
    expect(f.invoke("status", "9")).toMatchObject({
      outcome: { code: "GITHUB_FAILURE" },
    });
    expect(
      (await f.calls()).some(
        (call) =>
          call.command === "gh" &&
          JSON.stringify(call.args) === '["api","user"]' &&
          call.ambient === false,
      ),
    ).toBe(true);
  });

  it.each([
    ["operate", "run", "--issue", "9"],
    ["agent", "run", "--role", "reviewer", "--pr", "7"],
    [
      "build",
      "push",
      "--issue",
      "9",
      "--lane-nonce",
      "11111111-1111-4111-8111-111111111111",
    ],
    [
      "build",
      "sync",
      "--issue",
      "9",
      "--lane-nonce",
      "11111111-1111-4111-8111-111111111111",
    ],
  ])(
    "rejects missing credentials before spawning any dependency: %j",
    async (...args) => {
      const f = await fixture();
      expect(f.invoke(...args)).toMatchObject({
        status: 12,
        outcome: { code: "UNAUTHORIZED" },
      });
      expect(await f.calls()).toEqual([]);
    },
  );

  it.each([
    ["operate", "run", "--issue", "9", "--concurrency", "9"],
    ["agent", "run", "--role", "builder", "--issue", "9", "--unexpected"],
    [
      "integration",
      "install",
      "--runtime",
      "copilot",
      "--scope",
      "project",
      "--typo",
    ],
  ])(
    "rejects invalid options before spawning any dependency: %j",
    async (...args) => {
      const f = await fixture();
      expect(f.invoke(...args)).toMatchObject({
        status: 2,
        outcome: { code: "INVALID_INPUT" },
      });
      expect(await f.calls()).toEqual([]);
      expect(await readdir(f.repo)).toEqual([]);
    },
  );

  it("validates and isolates the assigned actor with actual Git and gh fixture processes", async () => {
    const f = await fixture();
    await writeFile(
      path.join(f.config, "config.yml"),
      JSON.stringify({
        schemaVersion: 1,
        orchestrator: "human",
        credentials: {
          triager: { actor: "triager", tokenEnv: "TRIAGER_FIXTURE_TOKEN" },
          builder: { actor: "builder", tokenEnv: "BUILDER_FIXTURE_TOKEN" },
        },
      }),
    );
    expect(f.invoke("triage", "inspect", "--issue", "9")).toMatchObject({
      outcome: { ok: false, code: "GITHUB_FAILURE" },
    });
    const calls = await f.calls();
    expect(calls[0]).toMatchObject({
      command: "git",
      assigned: false,
      ambient: false,
    });
    const github = calls.filter((call) => call.command === "gh");
    expect(
      github.some((call) => JSON.stringify(call.args) === '["api","user"]'),
    ).toBe(true);
    expect(github.length).toBeGreaterThanOrEqual(2);
    expect(github.every((call) => call.assigned === true)).toBe(true);
    expect(
      calls.every((call) => !call.ambient && !call.sibling && !call.model),
    ).toBe(true);
  });

  it("runs install dry-run through the compiled entrypoint without native registration", async () => {
    const f = await fixture();
    expect(
      f.invoke(
        "integration",
        "install",
        "--runtime",
        "copilot",
        "--scope",
        "project",
        "--dry-run",
      ),
    ).toMatchObject({
      status: 0,
      outcome: { ok: true, data: { dryRun: true, runtime: "copilot" } },
    });
    expect(await f.calls()).toEqual([]);
    expect(await readdir(f.repo)).toEqual([]);
  });
});

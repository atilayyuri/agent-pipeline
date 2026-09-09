import {
  chmod,
  lstat,
  mkdir,
  readFile,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  installIntegration as install,
  type IntegrationInstallDependencies,
  type IntegrationInstallOptions,
} from "../src/integrations.js";
import { FakeProcessRunner, NodeProcessRunner } from "../src/process.js";
import { runRuntimeWorker } from "../src/runtime.js";
import { cleanup, result, RoutingRunner, workspace } from "./helpers.js";

const directories: string[] = [];
const bundleRoot = path.resolve("../..");

function installIntegration(
  options: IntegrationInstallOptions,
  dependencies: IntegrationInstallDependencies,
) {
  return install(options, {
    environment: { PATH: process.env.PATH },
    ...dependencies,
  });
}

afterEach(async () => {
  await Promise.all(directories.splice(0).map(cleanup));
});

async function fixture() {
  const root = await workspace("integration");
  directories.push(root);
  const home = path.join(root, "home");
  await mkdir(home);
  const cliPath = path.join(root, "agent-pipeline");
  await writeFile(
    cliPath,
    `#!/usr/bin/env node
console.log(JSON.stringify({ok:true,data:{lanes:[{target:{kind:'issue',number:42},next:'builder',stop:null}]}}));`,
  );
  await chmod(cliPath, 0o755);
  return { cwd: root, home, cliPath, bundleRoot };
}

describe("opt-in integration installation", () => {
  it.each(["claude", "copilot"] as const)(
    "dry-run %s does not change configuration or invoke the runtime",
    async (runtime) => {
      const options = await fixture();
      const runner = new FakeProcessRunner();
      const installed = await installIntegration(
        { ...options, runtime, dryRun: true },
        { runner },
      );
      expect(installed.changed).toBe(true);
      expect(runner.requests).toEqual([]);
      for (const file of installed.files) {
        await expect(lstat(file)).rejects.toMatchObject({ code: "ENOENT" });
      }
    },
  );

  it("installs only managed Copilot files, repairs deletion and remains idempotent", async () => {
    const options = {
      ...(await fixture()),
      runtime: "copilot" as const,
      scope: "project" as const,
    };
    const runner = new FakeProcessRunner();
    const first = await installIntegration(options, { runner });
    const hook = first.files.find((file) =>
      file.endsWith("agent-pipeline.json"),
    )!;
    const agent = first.files.find((file) =>
      file.endsWith("agent-pipeline-orchestrator.agent.md"),
    )!;
    const config = JSON.parse(await readFile(hook, "utf8")) as {
      hooks: {
        preToolUse: Array<{ exec: string; args: string[] }>;
        sessionStart?: unknown;
      };
    };
    expect(config.hooks.preToolUse[0]?.args[0]).toBe(
      path.join(bundleRoot, "integrations/copilot/hook.mjs"),
    );
    expect(config.hooks.sessionStart).toBeUndefined();
    const agentText = await readFile(agent, "utf8");
    expect(agentText).toContain("disable-model-invocation: true");
    expect(agentText).toContain("user-invocable: true");
    expect(agentText).toContain("model: gpt-5.6-terra");
    expect(agentText).toContain("tools: [execute, read, search]");
    expect(agentText).toContain("agent-pipeline docs orchestrator");
    expect((await installIntegration(options, { runner })).changed).toBe(false);
    await unlink(agent);
    expect((await installIntegration(options, { runner })).changed).toBe(true);
    expect(await readFile(agent, "utf8")).toContain(
      "disable-model-invocation: true",
    );
    expect(runner.requests).toEqual([]);
  });

  it("defaults to module-relative trusted integration assets", async () => {
    const fixtureOptions = await fixture();
    await writeFile(
      path.join(fixtureOptions.cwd, "AGENTS.md"),
      "Target repository, not the CLI distribution",
    );
    const installed = await installIntegration(
      {
        runtime: "copilot",
        scope: "project",
        cwd: fixtureOptions.cwd,
        home: fixtureOptions.home,
        cliPath: fixtureOptions.cliPath,
      },
      { runner: new FakeProcessRunner() },
    );
    const hook = installed.files.find((file) =>
      file.endsWith("agent-pipeline.json"),
    )!;
    expect(await readFile(hook, "utf8")).toContain(
      path.join(bundleRoot, "integrations/copilot/hook.mjs"),
    );
  });

  it("refuses unrelated or externally modified hook content", async () => {
    const options = { ...(await fixture()), runtime: "copilot" as const };
    const runner = new FakeProcessRunner();
    const hook = path.join(options.home, ".copilot/hooks/agent-pipeline.json");
    await mkdir(path.dirname(hook), { recursive: true });
    await writeFile(hook, '{"unrelated":true}');
    await expect(installIntegration(options, { runner })).rejects.toMatchObject(
      { outcome: { code: "CONFLICT" } },
    );
    expect(await readFile(hook, "utf8")).toBe('{"unrelated":true}');
  });

  it("refuses to replace an unrelated Copilot orchestrator agent", async () => {
    const options = { ...(await fixture()), runtime: "copilot" as const };
    const runner = new FakeProcessRunner();
    const agent = path.join(
      options.home,
      ".copilot/agents/agent-pipeline-orchestrator.agent.md",
    );
    await mkdir(path.dirname(agent), { recursive: true });
    await writeFile(agent, "# unrelated agent\n");
    await expect(installIntegration(options, { runner })).rejects.toMatchObject(
      { outcome: { code: "CONFLICT" } },
    );
    expect(await readFile(agent, "utf8")).toBe("# unrelated agent\n");
  });

  it("does not register or execute the CLI at session start", async () => {
    const options = { ...(await fixture()), runtime: "copilot" as const };
    const first = path.join(options.cwd, "first");
    const second = path.join(options.cwd, "second");
    await Promise.all([mkdir(first), mkdir(second)]);
    await writeFile(path.join(first, "agent-pipeline"), "#!/bin/sh\nexit 0\n");
    await chmod(path.join(first, "agent-pipeline"), 0o755);
    await symlink(options.cliPath, path.join(second, "agent-pipeline"));
    const installed = await installIntegration(options, {
      runner: new FakeProcessRunner(),
      environment: {
        PATH: `${first}${path.delimiter}${second}${path.delimiter}${process.env.PATH ?? ""}`,
      },
    });

    const hook = installed.files.find((file) =>
      file.endsWith("agent-pipeline.json"),
    )!;
    const contents = await readFile(hook, "utf8");
    expect(contents).not.toContain(options.cliPath);
    expect(contents).not.toContain("sessionStart");
  });

  it("honors an explicit Copilot configuration home without touching default hooks", async () => {
    const options = { ...(await fixture()), runtime: "copilot" as const };
    const configHome = path.join(options.home, "copilot-profile");
    const installed = await installIntegration(options, {
      runner: new FakeProcessRunner(),
      environment: { PATH: process.env.PATH, COPILOT_HOME: configHome },
    });
    expect(installed.files).toContain(
      path.join(configHome, "hooks/agent-pipeline.json"),
    );
    expect(installed.files).toContain(
      path.join(
        configHome,
        "agents/agent-pipeline-orchestrator.agent.md",
      ),
    );
    await expect(
      lstat(path.join(options.home, ".copilot")),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("accepts its trusted project hook but refuses unrelated PR-controlled hooks", async () => {
    const options = {
      ...(await fixture()),
      runtime: "copilot" as const,
      scope: "project" as const,
    };
    await installIntegration(options, { runner: new FakeProcessRunner() });
    const request = {
      runtime: "copilot" as const,
      role: "builder" as const,
      issue: 42,
      cwd: options.cwd,
      laneNonce: "fixture-lane",
      stageDirectory: path.join(options.cwd, "worker-stage"),
      timeoutMs: 15_000,
    };
    const dependencies = {
      bundleRoot,
      runner: new NodeProcessRunner(),
      workerEnvironment: () => ({ PATH: process.env.PATH }),
      executable: process.execPath,
      executableArgs: [options.cliPath],
    };
    expect((await runRuntimeWorker(request, dependencies)).exitCode).toBe(0);
    await writeFile(
      path.join(options.cwd, ".github/hooks/untrusted.json"),
      '{"version":1,"hooks":{}}',
    );
    await expect(
      runRuntimeWorker(
        { ...request, stageDirectory: path.join(options.cwd, "refused-stage") },
        dependencies,
      ),
    ).rejects.toMatchObject({ outcome: { code: "BLOCKED" } });
    await expect(
      lstat(path.join(options.cwd, "refused-stage")),
    ).rejects.toMatchObject({ code: "ENOENT" });
  }, 30_000);

  it("registers a local Claude plugin through bounded native argv only on explicit installation", async () => {
    const options = { ...(await fixture()), runtime: "claude" as const };
    let marketplace = false;
    let installed = false;
    const runner = new RoutingRunner((request) => {
      if (request.args?.includes("list")) {
        return result(
          JSON.stringify(
            request.args.includes("marketplace")
              ? marketplace
                ? [
                    {
                      name: "agent-pipeline-local",
                      source: "directory",
                      path: path.join(
                        options.home,
                        ".config/agent-pipeline/integrations/claude",
                      ),
                    },
                  ]
                : []
              : installed
                ? [
                    {
                      id: "agent-pipeline-managed@agent-pipeline-local",
                      scope: "user",
                      enabled: true,
                    },
                  ]
                : [],
          ),
        );
      }
      if (request.args?.includes("add")) marketplace = true;
      if (request.args?.includes("install")) installed = true;
      return result();
    });
    const first = await installIntegration(options, { runner });
    expect(first.commands.map((command) => command.args.slice(0, 3))).toEqual([
      ["plugin", "marketplace", "add"],
      ["plugin", "install", "agent-pipeline-managed@agent-pipeline-local"],
    ]);
    expect(
      runner.requests.filter((request) => !request.args?.includes("list")),
    ).toHaveLength(2);
    const hooks = JSON.parse(
      await readFile(
        path.join(
          options.home,
          ".config/agent-pipeline/integrations/claude/plugin/hooks/hooks.json",
        ),
        "utf8",
      ),
    ) as { hooks: Record<string, unknown> };
    expect(hooks.hooks).not.toHaveProperty("SessionStart");
    expect(hooks.hooks).toHaveProperty("PreToolUse");
    expect(
      runner.requests.every((request) => request.timeoutMs === 60_000),
    ).toBe(true);
    expect((await installIntegration(options, { runner })).changed).toBe(false);
    expect(
      runner.requests.filter((request) => !request.args?.includes("list")),
    ).toHaveLength(2);
  });

  it("keeps legacy session context adapters silent without invoking the CLI", async () => {
    const options = await fixture();
    const runner = new NodeProcessRunner();
    for (const runtime of ["claude", "copilot"]) {
      const output = await runner.run({
        command: process.execPath,
        args: [
          path.join(bundleRoot, "integrations/copilot/context.mjs"),
          runtime,
          options.cliPath,
        ],
        cwd: options.cwd,
        env: { PATH: process.env.PATH },
        timeoutMs: 5_000,
      });
      expect(output.exitCode).toBe(0);
      expect(output.stdout).toBe("{}\n");
    }
  });

  it.skipIf(process.env.AGENT_PIPELINE_TEST_NATIVE_CLAUDE !== "1")(
    "registers with the installed Claude binary in an isolated fixture home",
    async () => {
      const options = { ...(await fixture()), runtime: "claude" as const };
      const runner = new NodeProcessRunner();
      const environment = {
        PATH: process.env.PATH,
        HOME: options.home,
        CLAUDE_CONFIG_DIR: path.join(options.home, ".claude"),
        DISABLE_AUTOUPDATER: "1",
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      };
      await installIntegration(options, { runner, environment });
      const listing = await runner.run({
        command: "claude",
        args: ["plugin", "marketplace", "list", "--json"],
        cwd: options.cwd,
        env: environment,
        timeoutMs: 30_000,
      });
      expect(listing.exitCode).toBe(0);
      const marketplaces: unknown = JSON.parse(listing.stdout);
      expect(marketplaces).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            name: "agent-pipeline-local",
            source: "directory",
            path: path.join(
              options.home,
              ".config/agent-pipeline/integrations/claude",
            ),
          }),
        ]),
      );
      const plugins = await runner.run({
        command: "claude",
        args: ["plugin", "list", "--json"],
        cwd: options.cwd,
        env: environment,
        timeoutMs: 30_000,
      });
      expect(JSON.parse(plugins.stdout)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: "agent-pipeline-managed@agent-pipeline-local",
            scope: "user",
            enabled: true,
          }),
        ]),
      );
      expect(
        (await installIntegration(options, { runner, environment })).changed,
      ).toBe(false);
      const relocatedCli = path.join(options.cwd, "relocated-agent-pipeline");
      await writeFile(relocatedCli, await readFile(options.cliPath, "utf8"));
      await chmod(relocatedCli, 0o755);
      const repaired = await installIntegration(
        { ...options, cliPath: relocatedCli },
        { runner, environment },
      );
      expect(repaired.commands.map((command) => command.args[1])).toEqual([
        "update",
      ]);
      const updated = await runner.run({
        command: "claude",
        args: ["plugin", "list", "--json"],
        cwd: options.cwd,
        env: environment,
        timeoutMs: 30_000,
      });
      expect(JSON.parse(updated.stdout)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: "agent-pipeline-managed@agent-pipeline-local",
            version: "1.0.2",
          }),
        ]),
      );
    },
    15_000,
  );
});

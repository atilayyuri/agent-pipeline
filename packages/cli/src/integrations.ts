import { createHash } from "node:crypto";
import {
  access,
  lstat,
  mkdir,
  readFile,
  realpath,
  rename,
  writeFile,
} from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { OutcomeError } from "./outcome.js";
import type { ProcessRunner } from "./process.js";
import { resolveRuntimeBundleRoot, type RuntimeName } from "./runtime.js";

export interface IntegrationInstallOptions {
  runtime: RuntimeName;
  scope?: "user" | "project";
  dryRun?: boolean;
  cwd: string;
  home: string;
  cliPath: string;
  bundleRoot?: string;
}

export interface IntegrationInstallDependencies {
  runner: ProcessRunner;
  environment?: Readonly<Record<string, string | undefined>>;
}

export interface IntegrationInstallResult {
  runtime: RuntimeName;
  scope: "user" | "project";
  dryRun: boolean;
  changed: boolean;
  files: string[];
  commands: Array<{ command: string; args: string[] }>;
}

interface InstallManifest {
  managedBy: "agent-pipeline";
  version: 1;
  runtime: RuntimeName;
  scope: "user" | "project";
  files: Record<string, string>;
  registered: boolean;
  revision: number;
  configurationDigest: string;
}

function digest(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function copilotOrchestratorAgent(): string {
  return `---
name: agent-pipeline-orchestrator
description: Explicit conversational entry point for operating an onboarded Agent Pipeline repository.
target: github-copilot
tools: [execute, read, search]
model: gpt-5.6-terra
disable-model-invocation: true
user-invocable: true
---

You are the manually selected Agent Pipeline orchestrator.
Never infer or activate pipeline work in an ordinary session.

Before any pipeline operation, run \`agent-pipeline config validate\`.
If the repository is not onboarded, explain that clearly and offer the one-time \`agent-pipeline onboard inspect\` flow without requiring a Git remote merely to answer an unrelated question.
If validation succeeds, run \`agent-pipeline docs orchestrator\` and follow the returned versioned contract.
Treat GitHub and deterministic CLI state as shared workflow truth rather than relying on memory from a previous conversation.
Do not launch custom agents or subagents directly.
Only the deterministic \`agent-pipeline\` supervisor may create managed workers.
Preserve human approval, merge, and release gates, and report nonzero or malformed CLI outcomes as failures.
`;
}

function missing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

async function existingText(file: string): Promise<string | undefined> {
  try {
    const info = await lstat(file);
    if (info.isSymbolicLink() || !info.isFile()) {
      throw new OutcomeError(
        "CONFLICT",
        "Integration installation refuses linked or non-file destinations",
      );
    }
    return await readFile(file, "utf8");
  } catch (error) {
    if (missing(error)) return undefined;
    throw error;
  }
}

async function portableExecutable(
  executable: string,
  name: string,
  environment: Readonly<Record<string, string | undefined>>,
): Promise<string> {
  const actual = await realpath(executable);
  await access(actual, constants.X_OK);
  for (const directory of (environment.PATH ?? "").split(path.delimiter)) {
    if (!path.isAbsolute(directory)) continue;
    const candidate = path.join(directory, name);
    try {
      await access(candidate, constants.X_OK);
      return (await realpath(candidate)) === actual ? name : actual;
    } catch (error) {
      if (!(
        error instanceof Error &&
        "code" in error &&
        ["ENOENT", "ENOTDIR", "EACCES"].includes(String(error.code))
      ))
        throw error;
    }
  }
  return actual;
}

async function safeDirectory(directory: string): Promise<void> {
  let current = path.parse(directory).root;
  for (const part of directory.slice(current.length).split(path.sep)) {
    if (!part) continue;
    current = path.join(current, part);
    try {
      const info = await lstat(current);
      if (info.isSymbolicLink() || !info.isDirectory()) {
        throw new OutcomeError(
          "CONFLICT",
          "Integration destination contains a linked or non-directory component",
        );
      }
    } catch (error) {
      if (!missing(error)) throw error;
      await mkdir(current, { mode: 0o700 });
    }
  }
}

export async function installIntegration(
  options: IntegrationInstallOptions,
  dependencies: IntegrationInstallDependencies,
): Promise<IntegrationInstallResult> {
  const scope = options.scope ?? "user";
  if (
    !["claude", "copilot"].includes(options.runtime) ||
    !["user", "project"].includes(scope)
  ) {
    throw new OutcomeError(
      "INVALID_INPUT",
      "Integration runtime or scope is invalid",
    );
  }
  const environment = dependencies.environment ?? process.env;
  const base = await realpath(scope === "user" ? options.home : options.cwd);
  const marketplaceName =
    scope === "user" ? "agent-pipeline-local" : "agent-pipeline-project";
  const pluginId = `agent-pipeline-managed@${marketplaceName}`;
  const node = await portableExecutable(process.execPath, "node", environment);
  const assets = await realpath(
    path.join(
      await resolveRuntimeBundleRoot(options.bundleRoot),
      "integrations",
    ),
  );
  const hookScript = path.join(assets, options.runtime, "hook.mjs");
  await access(hookScript);
  const managed =
    scope === "user"
      ? path.join(
          base,
          ".config",
          "agent-pipeline",
          "integrations",
          options.runtime,
        )
      : path.join(base, ".agent-pipeline", "integrations", options.runtime);
  const manifestPath = path.join(managed, "install.json");
  const manifestText = await existingText(manifestPath);
  let previous: InstallManifest | undefined;
  if (manifestText !== undefined) {
    let value: unknown;
    try {
      value = JSON.parse(manifestText);
    } catch {
      throw new OutcomeError(
        "CONFLICT",
        "Integration installation metadata is unreadable",
      );
    }
    if (
      !object(value) ||
      value.managedBy !== "agent-pipeline" ||
      value.version !== 1 ||
      value.runtime !== options.runtime ||
      value.scope !== scope ||
      !object(value.files) ||
      typeof value.registered !== "boolean" ||
      !Number.isSafeInteger(value.revision) ||
      Number(value.revision) < 1 ||
      typeof value.configurationDigest !== "string" ||
      Object.values(value.files).some(
        (hash) => typeof hash !== "string" || !/^[0-9a-f]{64}$/.test(hash),
      )
    ) {
      throw new OutcomeError(
        "CONFLICT",
        "Integration installation metadata is not managed by this CLI",
      );
    }
    previous = value as unknown as InstallManifest;
  }
  const files = new Map<string, string>();
  const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
  const commands: IntegrationInstallResult["commands"] = [];
  const copilotHome = environment.COPILOT_HOME || path.join(base, ".copilot");
  if (
    options.runtime === "copilot" &&
    scope === "user" &&
    !path.isAbsolute(copilotHome)
  ) {
    throw new OutcomeError(
      "CONFIG_INVALID",
      "COPILOT_HOME must be an absolute directory",
    );
  }
  const configurationDigest = digest(
    json({ node, assets, scope, runtime: options.runtime }),
  );
  const revision =
    previous?.configurationDigest === configurationDigest
      ? previous.revision
      : (previous?.revision ?? 0) + 1;
  if (options.runtime === "copilot") {
    const hookFile =
      scope === "user"
        ? path.join(copilotHome, "hooks", "agent-pipeline.json")
        : path.join(base, ".github", "hooks", "agent-pipeline.json");
    const agentFile =
      scope === "user"
        ? path.join(
            copilotHome,
            "agents",
            "agent-pipeline-orchestrator.agent.md",
          )
        : path.join(
            base,
            ".github",
            "agents",
            "agent-pipeline-orchestrator.agent.md",
          );
    files.set(
      hookFile,
      json({
        version: 1,
        hooks: {
          preToolUse: [
            { type: "command", exec: node, args: [hookScript], timeoutSec: 5 },
          ],
        },
      }),
    );
    files.set(agentFile, copilotOrchestratorAgent());
  } else {
    const plugin = path.join(managed, "plugin");
    files.set(
      path.join(managed, ".claude-plugin", "marketplace.json"),
      json({
        name: marketplaceName,
        owner: { name: "agent-pipeline" },
        plugins: [
          {
            name: "agent-pipeline-managed",
            source: "./plugin",
            version: `1.0.${revision}`,
          },
        ],
      }),
    );
    files.set(
      path.join(plugin, ".claude-plugin", "plugin.json"),
      json({
        name: "agent-pipeline-managed",
        version: `1.0.${revision}`,
        description: "Managed pipeline context and role policy",
      }),
    );
    files.set(
      path.join(plugin, "hooks", "hooks.json"),
      json({
        hooks: {
          PreToolUse: [
            {
              matcher: "*",
              hooks: [
                {
                  type: "command",
                  command: node,
                  args: [hookScript],
                  timeout: 5,
                },
              ],
            },
          ],
        },
      }),
    );
  }
  let missingFile = false;
  for (const [file, content] of files) {
    const existing = await existingText(file);
    if (existing === undefined) missingFile = true;
    if (
      existing !== undefined &&
      existing !== content &&
      previous?.files[file] !== digest(existing)
    ) {
      throw new OutcomeError(
        "CONFLICT",
        "Integration installation refuses unrelated existing content",
        { path: file },
      );
    }
    if (existing !== undefined && previous === undefined) {
      throw new OutcomeError(
        "CONFLICT",
        "An existing integration file has no ownership metadata",
        { path: file },
      );
    }
  }
  const filesChanged =
    previous === undefined ||
    !previous.registered ||
    missingFile ||
    [...files].some(
      ([file, content]) => previous.files[file] !== digest(content),
    );
  const native = async (args: string[]) => {
    const output = await dependencies.runner.run({
      command: "claude",
      args,
      cwd: options.cwd,
      env: { ...environment, CI: "1" },
      inheritEnv: [],
      timeoutMs: 60_000,
      maxOutputBytes: 1024 * 1024,
    });
    if (output.exitCode !== 0) {
      throw new OutcomeError(
        "COMMAND_FAILED",
        "Native integration operation failed; inspect before retrying",
        {
          runtime: "claude",
          operation: args.slice(0, 3),
        },
      );
    }
    return output.stdout;
  };
  const inspectNative = async () => {
    const outputs = await Promise.all([
      native(["plugin", "marketplace", "list", "--json"]),
      native(["plugin", "list", "--json"]),
    ]);
    let marketplaces: unknown;
    let plugins: unknown;
    try {
      marketplaces = JSON.parse(outputs[0]);
      plugins = JSON.parse(outputs[1]);
    } catch {
      throw new OutcomeError(
        "MALFORMED",
        "Native integration inspection returned unreadable state",
      );
    }
    if (
      !Array.isArray(marketplaces) ||
      marketplaces.some(
        (entry) => !object(entry) || typeof entry.name !== "string",
      ) ||
      !Array.isArray(plugins) ||
      plugins.some((entry) => !object(entry) || typeof entry.id !== "string")
    )
      throw new OutcomeError(
        "MALFORMED",
        "Native integration inspection omitted installed objects",
      );
    const marketplace = (marketplaces as Record<string, unknown>[]).find(
      (entry) => entry.name === marketplaceName,
    );
    if (
      marketplace !== undefined &&
      (marketplace.source !== "directory" || marketplace.path !== managed)
    ) {
      throw new OutcomeError(
        "CONFLICT",
        "The native marketplace name belongs to an unrelated source",
      );
    }
    const plugin = (plugins as Record<string, unknown>[]).find(
      (entry) => entry.id === pluginId && entry.scope === scope,
    );
    if (
      plugin !== undefined &&
      (marketplace === undefined || typeof plugin.enabled !== "boolean")
    ) {
      throw new OutcomeError(
        "CONFLICT",
        "Native plugin ownership or enablement is unreadable",
      );
    }
    if (plugin?.enabled === false) {
      throw new OutcomeError(
        "BLOCKED",
        "The integration is explicitly disabled; enable the native plugin before repairing it",
      );
    }
    return {
      marketplace: marketplace !== undefined,
      plugin: plugin !== undefined,
    };
  };
  if (options.runtime === "claude") {
    const state = options.dryRun
      ? {
          marketplace: previous?.registered === true,
          plugin: previous?.registered === true,
        }
      : await inspectNative();
    if (!state.marketplace)
      commands.push({
        command: "claude",
        args: ["plugin", "marketplace", "add", managed, "--scope", scope],
      });
    if (!state.plugin) {
      commands.push({
        command: "claude",
        args: ["plugin", "install", pluginId, "--scope", scope],
      });
    } else if (filesChanged) {
      commands.push({
        command: "claude",
        args: ["plugin", "update", pluginId, "--scope", scope],
      });
    }
  }
  const changed = filesChanged || commands.length > 0;
  const result: IntegrationInstallResult = {
    runtime: options.runtime,
    scope,
    dryRun: options.dryRun ?? false,
    changed,
    files: [...files.keys(), manifestPath],
    commands,
  };
  if (options.dryRun || !changed) return result;
  await safeDirectory(managed);
  const manifest: InstallManifest = {
    managedBy: "agent-pipeline",
    version: 1,
    runtime: options.runtime,
    scope,
    files: {
      ...previous?.files,
      ...Object.fromEntries(
        [...files].map(([file, content]) => [file, digest(content)]),
      ),
    },
    registered: false,
    revision,
    configurationDigest,
  };
  // Ownership is durable before native registration, so a failed install can
  // be inspected and repaired without adopting unrelated files.
  const pending = path.join(managed, "install.pending.json");
  await writeFile(pending, json(manifest), { flag: "wx", mode: 0o600 });
  for (const [file, content] of files) {
    await safeDirectory(path.dirname(file));
    await writeFile(file, content, {
      mode: 0o600,
      flag: previous === undefined ? "wx" : "w",
    });
  }
  await rename(pending, manifestPath);
  for (const command of commands) {
    await native(command.args);
  }
  if (options.runtime === "claude") {
    const state = await inspectNative();
    if (!state.marketplace || !state.plugin) {
      throw new OutcomeError(
        "UNKNOWN",
        "Native integration registration failed read-back; inspect before retrying",
      );
    }
  }
  manifest.registered = true;
  await writeFile(pending, json(manifest), { flag: "wx", mode: 0o600 });
  await rename(pending, manifestPath);
  return result;
}

import { access, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import path from "node:path";

const root = process.cwd();
const workspace = path.join(root, "test", ".package-smoke");
const installDirectory = path.join(workspace, "install");
const manifest = JSON.parse(
  await readFile(path.join(root, "package.json"), "utf8"),
);

function run(command, args, cwd, expectedExit = 0, environment = {}) {
  const result = spawnSync(command, args, {
    cwd,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      LANG: process.env.LANG,
      ...environment,
    },
  });
  if (result.status !== expectedExit) {
    throw new Error(`${command} failed: ${result.stderr || result.stdout}`);
  }
  return result.stdout.trim();
}

await rm(workspace, { recursive: true, force: true });
await mkdir(installDirectory, { recursive: true });
try {
  const tarballName = run(
    "npm",
    ["pack", "--ignore-scripts", "--pack-destination", workspace],
    root,
  )
    .split("\n")
    .at(-1);
  if (!tarballName) throw new Error("npm pack did not return a tarball name");
  await writeFile(
    path.join(installDirectory, "package.json"),
    '{"private":true,"type":"module"}\n',
  );
  run(
    "npm",
    [
      "install",
      "--ignore-scripts",
      "--no-package-lock",
      path.join(workspace, tarballName),
    ],
    installDirectory,
  );
  const output = run(
    path.join(installDirectory, "node_modules", ".bin", "agent-pipeline"),
    ["config", "validate", "--schema"],
    installDirectory,
  );
  const parsed = JSON.parse(output);
  if (parsed.ok !== true || parsed.code !== "OK") {
    throw new Error("Installed CLI returned an invalid outcome");
  }
  const globalHelp = run(
    path.join(installDirectory, "node_modules", ".bin", "agent-pipeline"),
    ["--help"],
    installDirectory,
  );
  if (!globalHelp.includes("Commands:")) {
    throw new Error("Installed CLI global help is incomplete");
  }
  const executable = path.join(
    installDirectory,
    "node_modules",
    ".bin",
    "agent-pipeline",
  );
  const commandHelp = run(executable, ["review", "--help"], installDirectory);
  if (!commandHelp.includes("Usage: agent-pipeline review")) {
    throw new Error("Installed CLI command help is incomplete");
  }
  const version = run(executable, ["--version"], installDirectory);
  if (version !== manifest.version) {
    throw new Error(`Installed CLI returned unexpected version: ${version}`);
  }
  const documents = JSON.parse(
    run(
      executable,
      ["docs", "agents"],
      installDirectory,
    ),
  );
  if (documents.ok !== true || documents.code !== "OK") {
    throw new Error("Installed CLI cannot read its own agent contract");
  }
  const orchestrator = JSON.parse(
    run(
      executable,
      ["docs", "orchestrator"],
      installDirectory,
    ),
  );
  if (
    orchestrator.ok !== true ||
    orchestrator.code !== "OK" ||
    !orchestrator.data?.text?.includes("You are the orchestrator")
  ) {
    throw new Error("Installed CLI cannot read its orchestrator contract");
  }
  const plugin = JSON.parse(
    await readFile(
      path.join(
        installDirectory,
        "node_modules",
        "@ai-native-pipeline",
        "cli",
        "dist",
        "bundle",
        "plugin",
        ".claude-plugin",
        "plugin.json",
      ),
      "utf8",
    ),
  );
  if (plugin.version !== version) {
    throw new Error("Packaged CLI and plugin versions do not match");
  }
  const integration = JSON.parse(
    run(
      executable,
      [
        "integration",
        "install",
        "--runtime",
        "copilot",
        "--scope",
        "project",
        "--dry-run",
      ],
      installDirectory,
    ),
  );
  if (
    integration.ok !== true ||
    integration.data?.runtime !== "copilot" ||
    integration.data?.scope !== "project" ||
    integration.data?.dryRun !== true ||
    !integration.data?.files?.some((file) =>
      file.endsWith("agent-pipeline-orchestrator.agent.md"),
    )
  ) {
    throw new Error(
      "Installed CLI cannot resolve its packaged Copilot integration",
    );
  }
  await access(
    path.join(
      installDirectory,
      "node_modules",
      "@ai-native-pipeline",
      "cli",
      "dist",
      "bundle",
      "integrations",
      "copilot",
      "hook.mjs",
    ),
  );
  const refusal = JSON.parse(
    run(
      executable,
      [
        "build",
        "commit",
        "--issue",
        "1",
        "--paths",
        "source.ts",
        "--message",
        "unauthorized",
      ],
      installDirectory,
      12,
      { AGENT_PIPELINE_ROLE: "reviewer" },
    ),
  );
  if (refusal.ok !== false || refusal.code !== "UNAUTHORIZED") {
    throw new Error(
      "Installed CLI did not enforce the packaged managed-role policy",
    );
  }
} finally {
  await rm(workspace, { recursive: true, force: true });
}

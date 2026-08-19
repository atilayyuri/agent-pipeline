import { mkdir, rm, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import path from "node:path";

const root = process.cwd();
const workspace = path.join(root, "test", ".package-smoke");
const installDirectory = path.join(workspace, "install");

function run(command, args, cwd) {
  const result = spawnSync(command, args, {
    cwd,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      LANG: process.env.LANG,
    },
  });
  if (result.status !== 0) {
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
  const commandHelp = run(
    path.join(installDirectory, "node_modules", ".bin", "agent-pipeline"),
    ["review", "--help"],
    installDirectory,
  );
  if (!commandHelp.includes("Usage: agent-pipeline review")) {
    throw new Error("Installed CLI command help is incomplete");
  }
  const version = run(
    path.join(installDirectory, "node_modules", ".bin", "agent-pipeline"),
    ["--version"],
    installDirectory,
  );
  if (version !== "0.1.1") {
    throw new Error(`Installed CLI returned unexpected version: ${version}`);
  }
} finally {
  await rm(workspace, { recursive: true, force: true });
}

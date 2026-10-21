import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const cli = ["pnpm", "--filter", "@ai-native-pipeline/cli"];

// Keep every integrity-job step accounted for, including its CI-only portions.
export const integrityCheckCoverage = {
  "Check out immutable source": {
    ciOnly:
      "GitHub checks out the immutable event SHA; local verification uses the managed worktree.",
  },
  "Enable the packaged package manager": {
    ciOnly:
      "Corepack bootstraps the fresh CI runner before Node's pnpm cache setup.",
  },
  "Set up Node.js": {
    ciOnly:
      "GitHub provisions Node 24 and its dependency cache; local tools are already installed.",
  },
  "Install locked dependencies": {
    ciOnly:
      "CI installs on a fresh runner; build prepare separately installs locked worktree dependencies.",
  },
  "Run repository validation": {
    local:
      "Documentation, whole-tree leak checks, static checks, selector regressions and plugin tests always run; CLI tests are selected by testPlan.",
    ciOnly:
      "The complete CLI suite, end-to-end selector benchmark and final build run in CI rather than on every diff.",
  },
  "Validate plugin and contract structure": {
    local: "node plugin/scripts/validate.mjs runs for every plugin/ change.",
    ciOnly:
      "Reusable-workflow input safety, manifest fields and published schema metadata are checked in CI with the caller's plugin_root and contract_paths_json.",
  },
  "Exercise the installed release package": {
    ciOnly:
      "Prepack and installed-package smoke checks exercise a release artifact on a clean CI runner.",
  },
  "Ensure validation did not mutate tracked files": {
    ciOnly:
      "CI checks its clean checkout after the complete validation and packaging sequence.",
  },
  "Validate labels against exported CLI lifecycle": {
    ciOnly:
      "Exported lifecycle parity uses the complete CI build's dist module.",
  },
  "Validate GitHub workflow enforcement structure": {
    ciOnly:
      "CI validates the repository's GitHub enforcement templates independently of changed-file test selection.",
  },
};

export function parseChangedFiles(value) {
  if (value === undefined) return undefined;
  const files = JSON.parse(value);
  if (
    !Array.isArray(files) ||
    files.length === 0 ||
    files.some(
      (file) =>
        typeof file !== "string" ||
        file === "" ||
        file.startsWith("/") ||
        file.includes("\\") ||
        file.includes("\0") ||
        file.split("/").some((part) => part === ".." || part === "."),
    )
  ) {
    throw new Error(
      "AGENT_PIPELINE_CHANGED_FILES must be a nonempty array of repository-relative paths",
    );
  }
  return [...new Set(files)].sort();
}

export function testPlan(
  files,
  {
    exists = (file) => existsSync(path.join(root, file)),
    integrationFiles = () =>
      readdirSync(path.join(root, "packages/cli/test"))
        .filter((file) => file.endsWith(".integration.test.ts"))
        .map((file) => `test/${file}`),
  } = {},
) {
  // Nested Markdown can be runtime assets or fixtures outside Vitest's import graph.
  const inputs = files.filter(
    (file) => !file.endsWith(".md") || file.includes("/") || !exists(file),
  );
  if (inputs.length === 0) return { mode: "documentation", argv: undefined };
  if (
    inputs.some(
      (file) =>
        !exists(file) ||
        !/^packages\/cli\/(?:src\/.+\.ts|test\/.+\.test\.ts)$/.test(file),
    )
  ) {
    return { mode: "full", argv: ["pnpm", "test"] };
  }
  const related = inputs.map((file) => file.slice("packages/cli/".length));
  if (inputs.some((file) => file.startsWith("packages/cli/src/"))) {
    // Built-CLI tests load dist and on-disk fixtures, outside Vitest's import graph.
    const integrations = integrationFiles();
    if (integrations.length === 0) {
      throw new Error("The CLI integration-test inventory is empty");
    }
    related.push(...integrations);
  }
  return {
    mode: "related",
    argv: [
      ...cli,
      "exec",
      "vitest",
      "related",
      "--run",
      ...new Set(related.sort()),
    ],
  };
}

function runCommand([command, ...args]) {
  const result = spawnSync(command, args, { cwd: root, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(
      `${command} ${args.join(" ")} failed (${result.signal ?? result.status ?? "unknown status"})`,
    );
  }
}

export function validateLocal(
  files,
  { run = runCommand, plan = testPlan } = {},
) {
  const fallback = files === undefined;
  if (fallback) {
    console.log(
      "[validate:local] AGENT_PIPELINE_CHANGED_FILES is absent; falling back to full validation (pnpm validate)",
    );
  }
  const selected = fallback ? { mode: "full" } : plan(files);
  const commands = fallback
    ? [["pnpm", "validate"]]
    : [
        ["pnpm", "docs:check"],
        ["pnpm", "leaks:check"],
        ["pnpm", "test:secret-scan"],
        ["pnpm", "format:check"],
        ["pnpm", "lint"],
        ["pnpm", "typecheck"],
        [process.execPath, "--test", "scripts/validate-local.test.mjs"],
        ...(files.some((file) => file.startsWith("plugin/"))
          ? [["node", "plugin/scripts/validate.mjs"]]
          : []),
        ...(selected.argv === undefined ? [] : [selected.argv]),
        ["pnpm", "test:plugin"],
      ];
  const started = performance.now();
  const steps = commands.map((argv) => {
    const start = performance.now();
    run(argv);
    const durationMs = Math.round(performance.now() - start);
    console.log(`[validate:local] ${argv.join(" ")}: ${durationMs} ms`);
    return { argv, durationMs };
  });
  return {
    files,
    mode: selected.mode,
    steps,
    durationMs: Math.round(performance.now() - started),
  };
}

if (
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const report = validateLocal(
    parseChangedFiles(process.env.AGENT_PIPELINE_CHANGED_FILES),
  );
  const output = path.join(
    root,
    "packages/cli/test/.work/local-validation-timings.json",
  );
  mkdirSync(path.dirname(output), { recursive: true });
  writeFileSync(output, `${JSON.stringify(report, null, 2)}\n`);
  console.log(`[validate:local] Total: ${report.durationMs} ms`);
}

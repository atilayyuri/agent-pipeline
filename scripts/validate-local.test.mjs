import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { availableParallelism, tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import ts from "typescript";
import {
  integrityCheckCoverage,
  parseChangedFiles,
  testPlan,
  validateLocal,
} from "./validate-local.mjs";

const source = "packages/cli/src/outcome.ts";
const unit = "packages/cli/test/outcome.test.ts";
const { parse } = createRequire(
  new URL("../packages/cli/package.json", import.meta.url),
)("yaml");
const options = {
  exists: () => true,
  integrationFiles: () => ["test/bin.integration.test.ts"],
};

test("accepts only a known nonempty, safe changed-file inventory", () => {
  assert.deepEqual(parseChangedFiles(JSON.stringify([unit, source, unit])), [
    source,
    unit,
  ]);
  for (const value of [
    "",
    "null",
    "{}",
    "[]",
    "[null]",
    '[""]',
    '["/outside.ts"]',
    '["../outside.ts"]',
    '["src/../outside.ts"]',
    '["./file.ts"]',
    '["src\\\\file.ts"]',
    '["src/\\u0000file.ts"]',
  ]) {
    assert.throws(() => parseChangedFiles(value));
  }
});

test("reports and runs full validation when the changed-file inventory is absent", (context) => {
  assert.equal(parseChangedFiles(undefined), undefined);
  const log = context.mock.method(console, "log", () => {});
  const commands = [];
  const report = validateLocal(parseChangedFiles(undefined), {
    run: (argv) => commands.push(argv),
    plan: () => {
      throw new Error("Missing inventories must not use changed-file routing");
    },
  });
  assert.equal(report.mode, "full");
  assert.deepEqual(commands, [["pnpm", "validate"]]);
  assert.match(
    log.mock.calls[0].arguments[0],
    /AGENT_PIPELINE_CHANGED_FILES is absent; falling back to full validation/,
  );
  assert.throws(
    () =>
      validateLocal(undefined, {
        run: () => {
          throw new Error("full validation failed");
        },
      }),
    /full validation failed/,
  );
});

test("selects related source and test inputs plus dynamically loaded integration tests", () => {
  assert.deepEqual(testPlan([source, unit], options), {
    mode: "related",
    argv: [
      "pnpm",
      "--filter",
      "@ai-native-pipeline/cli",
      "exec",
      "vitest",
      "related",
      "--run",
      "src/outcome.ts",
      "test/bin.integration.test.ts",
      "test/outcome.test.ts",
    ],
  });
  assert.deepEqual(testPlan([unit], options).argv.slice(-1), [
    "test/outcome.test.ts",
  ]);
  assert.deepEqual(
    testPlan(["OPERATOR.md", source, unit], options),
    testPlan([source, unit], options),
  );
});

test("fails closed when integration inventory is missing or unreadable", () => {
  assert.throws(
    () => testPlan([source], { ...options, integrationFiles: () => [] }),
    /inventory is empty/,
  );
  assert.throws(
    () =>
      testPlan([source], {
        ...options,
        integrationFiles: () => {
          throw new Error("unreadable inventory");
        },
      }),
    /unreadable inventory/,
  );
});

test("falls back to all CLI tests for deleted, global, fixture and unmapped inputs", () => {
  for (const file of [
    "package.json",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    ".agent-pipeline.yml",
    ".github/workflows/ci.yml",
    "eslint.config.mjs",
    "tsconfig.base.json",
    "packages/cli/tsconfig.json",
    "packages/cli/vitest.config.mjs",
    "packages/cli/test/global-setup.ts",
    "packages/cli/test/helpers.ts",
    "packages/cli/test/delivery-suites.ts",
    "packages/cli/test/fixtures/local-gh.mjs",
    "plugin/scripts/validate.mjs",
    "scripts/validate-local.mjs",
    "new-surface/code.ts",
  ]) {
    assert.deepEqual(testPlan([unit, file], options), {
      mode: "full",
      argv: ["pnpm", "test"],
    });
  }
  for (const file of [unit, source, "OPERATOR.md"]) {
    assert.equal(testPlan([file], { exists: () => false }).mode, "full");
  }
});

test("runs all CLI tests for Markdown fixtures, alone or mixed with documentation or source", () => {
  for (const file of [
    "plugin/skills/review/SKILL.md",
    "plugin/agents/reviewer.md",
    "plugin/skills/review/references/full.md",
    "integrations/copilot/agents/agent-pipeline-orchestrator.agent.md",
    "packages/cli/test/fixtures/example.md",
    ".decisions/0003-rule-and-record-never-argue-with-the-agent.md",
    "new-surface/fixture.md",
  ]) {
    for (const files of [[file], ["OPERATOR.md", file], [source, file]]) {
      assert.deepEqual(testPlan(files, options), {
        mode: "full",
        argv: ["pnpm", "test"],
      });
    }
  }
  const commands = [];
  const report = validateLocal(["plugin/skills/review/SKILL.md"], {
    run: (argv) => commands.push(argv),
  });
  assert.equal(report.mode, "full");
  assert.deepEqual(commands.at(-2), ["pnpm", "test"]);
});

test("existing top-level documentation skips only CLI tests, not required static or plugin checks", () => {
  assert.deepEqual(testPlan(["README.md", "OPERATOR.md"], options), {
    mode: "documentation",
    argv: undefined,
  });
  const commands = [];
  const report = validateLocal(["OPERATOR.md"], {
    run: (argv) => commands.push(argv),
  });
  assert.equal(report.mode, "documentation");
  assert.deepEqual(
    commands.map((argv) => argv.slice(1)),
    [
      ["docs:check"],
      ["leaks:check"],
      ["test:secret-scan"],
      ["format:check"],
      ["lint"],
      ["typecheck"],
      ["--test", "scripts/validate-local.test.mjs"],
      ["test:plugin"],
    ],
  );
});

test("runs the full CLI suite for changes under .decisions/", () => {
  for (const file of [
    ".decisions/0001-new-rule.md",
    ".decisions/0014_new-rule.md",
    ".decisions/14-new-rule.md",
    ".decisions/README.md",
  ]) {
    for (const files of [[file], ["README.md", file], [unit, source, file]]) {
      assert.deepEqual(testPlan(files, options), {
        mode: "full",
        argv: ["pnpm", "test"],
      });
    }
  }
  const commands = [];
  const report = validateLocal([".decisions/0001-new-rule.md"], {
    run: (argv) => commands.push(argv),
    plan: (files) => testPlan(files, options),
  });
  assert.equal(report.mode, "full");
  assert.deepEqual(commands.at(-2), ["pnpm", "test"]);
});

test("runs the plugin validator for any plugin change, including skills and deleted files", () => {
  for (const file of [
    "plugin/skills/handoff/SKILL.md",
    "plugin/scripts/validate-plugin.mjs",
    "plugin/.claude-plugin/plugin.json",
    "plugin/deleted.md",
  ]) {
    const commands = [];
    validateLocal(["OPERATOR.md", file], {
      run: (argv) => commands.push(argv),
    });
    assert.equal(
      commands.filter(
        (argv) => argv.join(" ") === "node plugin/scripts/validate.mjs",
      ).length,
      1,
      file,
    );
  }
});

test("does not require the plugin validator without a plugin/ change", () => {
  for (const files of [
    ["OPERATOR.md"],
    [source],
    [unit],
    ["scripts/validate-local.mjs"],
    ["plugin-other/skills/handoff/SKILL.md"],
  ]) {
    const commands = [];
    validateLocal(files, {
      run: (argv) => commands.push(argv),
      plan: (files) => testPlan(files, options),
    });
    assert.ok(
      commands.every((argv) => !argv.includes("plugin/scripts/validate.mjs")),
    );
  }
});

test("propagates plugin validator failures before running the selected CLI tests", () => {
  const commands = [];
  assert.throws(
    () =>
      validateLocal(["plugin/skills/handoff/SKILL.md"], {
        run: (argv) => {
          commands.push(argv);
          if (argv.includes("plugin/scripts/validate.mjs")) {
            throw new Error("unsupported CLI command handoff claim");
          }
        },
      }),
    /unsupported CLI command handoff claim/,
  );
  assert.deepEqual(commands.at(-1), ["node", "plugin/scripts/validate.mjs"]);
  assert.ok(commands.every((argv) => argv.join(" ") !== "pnpm test"));
});

test("a failing plugin validator fails local verification without writing successful evidence", () => {
  const root = realpathSync(
    mkdtempSync(path.join(tmpdir(), "pipeline-validation-plugin-")),
  );
  try {
    mkdirSync(path.join(root, "scripts"));
    const script = path.join(root, "scripts", "validate-local.mjs");
    copyFileSync(new URL("./validate-local.mjs", import.meta.url), script);
    writeFileSync(path.join(root, "scripts/validate-local.test.mjs"), "");
    const bin = path.join(root, "bin");
    mkdirSync(bin);
    const pnpm = path.join(bin, "pnpm");
    writeFileSync(pnpm, `#!${process.execPath}\n`);
    chmodSync(pnpm, 0o755);
    mkdirSync(path.join(root, "plugin/scripts"), { recursive: true });
    writeFileSync(
      path.join(root, "plugin/scripts/validate.mjs"),
      'console.error("unsupported CLI command handoff claim"); process.exitCode = 1;\n',
    );
    const result = spawnSync(process.execPath, [script], {
      cwd: root,
      env: {
        ...process.env,
        PATH: `${bin}${path.delimiter}${path.dirname(process.execPath)}`,
        AGENT_PIPELINE_CHANGED_FILES: JSON.stringify([
          "plugin/skills/handoff/SKILL.md",
        ]),
      },
      encoding: "utf8",
      timeout: 30_000,
    });
    if (result.error) throw result.error;
    assert.notEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stderr, /unsupported CLI command handoff claim/);
    assert.match(
      result.stderr,
      /node plugin\/scripts\/validate\.mjs failed \(1\)/,
    );
    assert.throws(
      () =>
        readFileSync(
          path.join(
            root,
            "packages/cli/test/.work/local-validation-timings.json",
          ),
        ),
      { code: "ENOENT" },
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("accounts for every integrity-job step locally or with a CI-only reason", () => {
  const workflow = parse(
    readFileSync(
      new URL(
        "../.github/workflows/reusable-plugin-contract-integrity.yml",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  const checkCoverage = (steps) => {
    assert.deepEqual(
      steps.map((step) => step.name).sort(),
      Object.keys(integrityCheckCoverage).sort(),
      "Update integrityCheckCoverage when the integrity workflow gains or changes a step",
    );
    for (const { name } of steps) {
      const coverage = integrityCheckCoverage[name];
      assert.ok(coverage.local || coverage.ciOnly, `${name}: missing coverage`);
      for (const reason of Object.values(coverage)) {
        assert.equal(typeof reason, "string");
        assert.ok(reason.trim().length > 0, `${name}: missing explanation`);
      }
    }
  };
  const steps = workflow.jobs.validate.steps;
  checkCoverage(steps);
  assert.throws(
    () =>
      checkCoverage([
        ...steps,
        { name: "A new uncovered CI check", run: "node new-check.mjs" },
      ]),
    /Update integrityCheckCoverage/,
  );
});

test("runs the selected tests and propagates failures without successful evidence", () => {
  const commands = [];
  validateLocal([unit], {
    run: (argv) => commands.push(argv),
    plan: (files) => testPlan(files, options),
  });
  assert.deepEqual(commands.at(-2), testPlan([unit], options).argv);
  assert.throws(
    () =>
      validateLocal([unit], {
        run: () => {
          throw new Error("lint failed");
        },
      }),
    /lint failed/,
  );
});

test("runs whole-tree leak checks after documentation and propagates their failures", () => {
  for (const files of [["OPERATOR.md"], [unit], ["scripts/check-leaks.mjs"]]) {
    const commands = [];
    assert.throws(
      () =>
        validateLocal(files, {
          run: (argv) => {
            commands.push(argv);
            if (argv.includes("leaks:check")) {
              throw new Error("home-path leak");
            }
          },
          plan: (files) => testPlan(files, options),
        }),
      /home-path leak/,
    );
    assert.deepEqual(commands, [
      ["pnpm", "docs:check"],
      ["pnpm", "leaks:check"],
    ]);
  }
});

test("registers every split delivery suite exactly once", () => {
  const directory = new URL("../packages/cli/test/", import.meta.url);
  const file = ts.createSourceFile(
    "delivery-suites.ts",
    readFileSync(new URL("delivery-suites.ts", directory), "utf8"),
    ts.ScriptTarget.Latest,
    true,
  );
  const suites = file.statements
    .filter(
      (statement) =>
        ts.isFunctionDeclaration(statement) &&
        statement.modifiers?.some(
          (modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword,
        ),
    )
    .map((statement) => statement.name.text)
    .sort();
  const registered = readdirSync(directory)
    .filter((name) => /^delivery-.+\.integration\.test\.ts$/.test(name))
    .flatMap((name) => {
      const source = readFileSync(new URL(name, directory), "utf8");
      const imported =
        /import \{ (\w+) \} from "\.\/delivery-suites\.js";/.exec(source);
      assert.ok(imported, `${name}: missing delivery suite import`);
      assert.ok(source.includes(`\n${imported[1]}();`));
      return [imported[1]];
    })
    .sort();
  assert.ok(suites.length > 1);
  assert.deepEqual(registered, suites);
});

test("limits local test contention without reducing CI worker capacity", () => {
  for (const ci of [false, true]) {
    const env = { ...process.env };
    if (ci) env.CI = "true";
    else delete env.CI;
    const result = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "--eval",
        'import config from "./packages/cli/vitest.config.mjs"; console.log(config.test.maxWorkers);',
      ],
      {
        cwd: new URL("../", import.meta.url),
        env,
        encoding: "utf8",
        timeout: 30_000,
      },
    );
    if (result.error) throw result.error;
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.equal(
      Number(result.stdout.trim()),
      Math.min(ci ? 6 : 2, availableParallelism()),
    );
  }
});

test("keeps full validation required in CI and shipping while builders use the local command", () => {
  const read = (file) =>
    readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
  const adapter = parse(read(".agent-pipeline.yml"));
  assert.deepEqual(adapter.commands.validate.run, ["pnpm", "validate:local"]);
  assert.equal(adapter.commands.validate.required, true);
  assert.equal(adapter.commands.validate.when, "always");
  assert.deepEqual(adapter.github.requiredChecks, [
    "Required CI / Aggregate required checks",
    "Validate / Validate plugin and contracts",
  ]);
  assert.match(
    read(".github/workflows/reusable-plugin-contract-integrity.yml"),
    /^\s+pnpm validate$/m,
  );
  const workflow = read(".github/workflows/ci.yml");
  assert.match(
    workflow,
    /uses: \.\/\.github\/workflows\/reusable-plugin-contract-integrity\.yml/,
  );
  assert.deepEqual(parse(workflow).jobs.required.needs, [
    "integrity",
    "secret-scan",
  ]);
  const full = read("scripts/validate.mjs");
  assert.match(full, /"docs:check",\s*"leaks:check",/);
  assert.equal(
    JSON.parse(read("package.json")).scripts["leaks:check"],
    "node --test scripts/check-leaks.test.mjs && node scripts/check-leaks.mjs",
  );
  for (const step of [
    "docs:check",
    "leaks:check",
    "test:secret-scan",
    "format:check",
    "lint",
    "typecheck",
    "test:validation",
    "test",
    "test:plugin",
    "build",
  ]) {
    assert.ok(full.includes(`"${step}"`), `Full validation lost ${step}`);
  }
});

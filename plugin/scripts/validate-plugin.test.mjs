import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  commonCommands,
  evaluatePipelineArguments,
  roleCommands,
} from "./bash-policy.mjs";

const plugin = fileURLToPath(new URL("../", import.meta.url));

test("validator accepts the read-only audit skills", () => {
  const result = spawnSync(
    process.execPath,
    [path.join(plugin, "scripts/validate-plugin.mjs")],
    { encoding: "utf8", env: { PATH: process.env.PATH } },
  );
  assert.equal(result.status, 0, result.stderr);
});

test("documenting operator binding grants no role human authority", async () => {
  const skill = await readFile(
    path.join(plugin, "skills/adr/SKILL.md"),
    "utf8",
  );
  assert.match(skill, /agent-pipeline operate bind --issue N --pr P --dry-run/);
  for (const role of Object.keys(roleCommands)) {
    for (const args of [
      ["operate", "bind", "--issue", "9", "--pr", "7"],
      ["decide", "record"],
    ]) {
      const decision = evaluatePipelineArguments(args, role, {});
      assert.equal(decision.allowed, false, `${role}: ${args.join(" ")}`);
    }
  }
});

for (const [verb, status] of [
  ["claim", 0],
  ["unknown", 1],
]) {
  test(`validator checks handoff command references: ${verb}`, async () => {
    const directory = await mkdtemp(
      path.join(os.tmpdir(), "pipeline-handoff-command-"),
    );
    try {
      const copy = path.join(directory, "plugin");
      await cp(plugin, copy, { recursive: true });
      const file = path.join(copy, "skills/handoff/SKILL.md");
      const source = await readFile(file, "utf8");
      assert.match(source, /`agent-pipeline handoff claim --issue/);
      await writeFile(
        file,
        source.replace(
          "`agent-pipeline handoff claim --issue",
          `\`agent-pipeline handoff ${verb} --issue`,
        ),
      );
      const result = spawnSync(
        process.execPath,
        [path.join(copy, "scripts/validate.mjs")],
        { encoding: "utf8", env: { PATH: process.env.PATH } },
      );
      assert.equal(result.status, status, result.stderr || result.stdout);
      if (status !== 0) {
        assert.ok(
          result.stderr.includes(
            `skills/handoff/SKILL.md: references unsupported CLI command handoff ${verb}`,
          ),
          result.stderr,
        );
      }
    } finally {
      await rm(directory, { recursive: true });
    }
  });
}

for (const skill of ["test-audit", "architecture-audit", "deslop-comments"]) {
  for (const [label, tools] of [
    ...["Edit", "Write", "MultiEdit", "NotebookEdit", "Write(**)"].map(
      (tool) => [tool, `allowed-tools: Bash Read Grep Glob ${tool}\n`],
    ),
    ["Write in a YAML list", "allowed-tools:\n  - Bash\n  - Read\n  - Write\n"],
  ]) {
    test(`validator rejects ${skill} allowing ${label}`, async () => {
      const directory = await mkdtemp(
        path.join(os.tmpdir(), "pipeline-read-only-skill-"),
      );
      try {
        const copy = path.join(directory, "plugin");
        await cp(plugin, copy, { recursive: true });
        const file = path.join(copy, "skills", skill, "SKILL.md");
        const source = await readFile(file, "utf8");
        assert.match(source, /allowed-tools: Bash Read Grep Glob\n/);
        await writeFile(
          file,
          source.replace("allowed-tools: Bash Read Grep Glob\n", tools),
        );
        const result = spawnSync(
          process.execPath,
          [path.join(copy, "scripts/validate-plugin.mjs")],
          { encoding: "utf8", env: { PATH: process.env.PATH } },
        );
        assert.equal(result.status, 1, result.stdout);
        assert.ok(
          result.stderr.includes(
            `skills/${skill}/SKILL.md: read-only skills must not allow`,
          ),
          result.stderr,
        );
      } finally {
        await rm(directory, { recursive: true });
      }
    });
  }
}

test("builder command documentation exactly matches the Bash policy", async () => {
  const brief = await readFile(path.join(plugin, "agents/builder.md"), "utf8");
  const section = brief.match(
    /## Allowed agent-pipeline commands\n([\s\S]*?)(?=\n## )/,
  );
  assert.ok(section, "builder must document its allowed commands");
  const documented = [
    ...section[1].matchAll(/`agent-pipeline ([a-z]+(?: [a-z-]+)?)`/g),
  ].map((match) => match[1]);
  assert.equal(new Set(documented).size, documented.length);
  assert.deepEqual(
    documented.sort(),
    [...new Set([...commonCommands, ...roleCommands.builder])].sort(),
  );
  for (const command of documented) {
    const decision = evaluatePipelineArguments(
      command.split(" "),
      "builder",
      {},
    );
    assert.equal(decision.allowed, true, `${command}: ${decision.reason}`);
  }
  for (const args of [
    ["status", "111"],
    ["status", "101"],
    ["review", "prepare", "--pr", "113"],
    ["claim", "acquire", "--issue", "114"],
  ]) {
    const decision = evaluatePipelineArguments(args, "builder", {});
    assert.equal(decision.allowed, false, args.join(" "));
  }
});

test("builder uses only its contract and repository files for implementation facts", async () => {
  const brief = await readFile(path.join(plugin, "agents/builder.md"), "utf8");
  assert.match(
    brief,
    /The immutable issue contract and repository files are your only sources for implementation facts\./,
  );
  assert.match(brief, /Do not look up other issues or pull requests\./);
  assert.match(
    brief,
    /If the issue contract lacks a fact the change needs, stop and name the missing fact/,
  );
  assert.match(brief, /Do not run unlisted commands as context probes\./);
});

test("builder fails closed on older CLIs without CI diagnostics support", async () => {
  const brief = await readFile(path.join(plugin, "agents/builder.md"), "utf8");
  assert.match(
    brief,
    /Use the supervisor's CI output or `data\.ciFindings` when supplied\./,
  );
  assert.match(
    brief,
    /If both are missing, do not infer `empty`: read the build command inventory with `agent-pipeline build prepare --help` before attempting a separate CI read\./,
  );
  assert.equal(
    evaluatePipelineArguments(["build", "prepare", "--help"], "builder", {})
      .allowed,
    true,
  );
  assert.match(
    brief,
    /Invoke `build ci-findings` only if help advertises it and the supervisor's stage allowlist permits it\./,
  );
  assert.match(
    brief,
    /If either condition is unmet, report `CI findings unreadable: installed CLI or stage permissions do not support CI diagnostics`/,
  );
  assert.match(
    brief,
    /On a CI `build-repair` stage, stop for an operator to align the CLI and plugin; do not spend a no-change verification run or push without diagnostics\./,
  );
  assert.match(
    brief,
    /A review-only repair may continue with its trusted review findings, explicitly reporting unavailable CI diagnostics\./,
  );
  assert.match(
    brief,
    /Never use `gh` or another GitHub read as a fallback, and any nonzero CLI outcome still stops the stage\./,
  );
});

test("builder permits only bounded, diagnosed commit-scope and verification repair loops", async () => {
  const brief = await readFile(path.join(plugin, "agents/builder.md"), "utf8");
  assert.match(
    brief,
    /at most 3 verification attempts per stage, counting the initial attempt/,
  );
  assert.match(
    brief,
    /Only a well-formed `verify commands` outcome with code `COMMAND_FAILED` and diagnostics/,
  );
  for (const field of [
    "argv",
    "exitCode",
    "timedOut",
    "outputDigest",
    "stdoutTail",
    "stderrTail",
  ]) {
    assert.ok(brief.includes(`\`${field}\``), field);
  }
  assert.match(
    brief,
    /fix the diagnosed cause inside the immutable issue contract, commit the exact repair paths with `build commit`, and verify again/,
  );
  assert.match(brief, /third attempt fails/);
  assert.match(
    brief,
    /Stop on lost claims, moved heads, policy changes, missing evidence, malformed outcomes, or any other nonzero CLI outcome/,
  );
  assert.match(
    brief,
    /The only exceptions are the one corrected `build commit` retry/,
  );
  assert.match(
    brief,
    /Only when `build commit` returns `BLOCKED` with message `Dirty paths must exactly match the explicit issue scope` and readable `data.dirty` and `data.requested` path lists, allow one corrected `build commit` retry with `--paths` exactly equal to `data.dirty`/,
  );
  assert.match(
    brief,
    /Every listed file must be known to have been changed by this lane for this issue/,
  );
  assert.match(brief, /If ownership is uncertain, stop\./);
  assert.match(
    brief,
    /Stop on every other `BLOCKED` outcome from `build commit`, or if the corrected retry fails\./,
  );
  assert.match(
    brief,
    /formatter or any other commit failure still stops the stage/,
  );
  assert.match(
    brief,
    /never omit checks, weaken policy, or reuse stale evidence/,
  );
  assert.match(brief, /do not run a formatter directly or widen `--paths`/);
});

test("builder refreshes setup after commits without retrying stale-setup blocks", async () => {
  const brief = await readFile(path.join(plugin, "agents/builder.md"), "utf8");
  assert.match(
    brief,
    /After every successful `build commit`, including verification repairs, run `agent-pipeline build prepare --issue <number> --lane-nonce <nonce> \[--pr <repair-pr>\]` again before verification\./,
  );
  assert.match(
    brief,
    /a stale-setup `BLOCKED` outcome names `build prepare`, but remains a stop under the existing nonzero-outcome rule, not permission to retry\./,
  );
});

test("builder permits only guarded, scope-preserving base-conflict recovery", async () => {
  const brief = await readFile(path.join(plugin, "agents/builder.md"), "utf8");
  assert.match(
    brief,
    /Only when `build sync` returns `BLOCKED` with `data.restored: true` and a readable, nonempty `conflicts` list in `data`/,
  );
  assert.match(
    brief,
    /rerun the same issue, lane nonce, and optional repair PR command once with `--keep-conflicts`/,
  );
  assert.match(
    brief,
    /Continue only if that command returns `BLOCKED` with `data.kept: true`, `data.restored: false`, and a readable, nonempty `conflicts` list in `data`/,
  );
  assert.match(
    brief,
    /Resolve only the files the kept `build sync` reports in its `conflicts` list/,
  );
  assert.match(
    brief,
    /If keeping both sides is not possible without changing the issue's scope or the base change's behaviour, stop and report instead of resolving\./,
  );
  assert.match(
    brief,
    /Do not edit other files or stage or commit the resolution yourself\./,
  );
  assert.match(
    brief,
    /run `agent-pipeline build sync --issue <number> --lane-nonce <nonce> \[--pr <repair-pr>\] --continue` once/,
  );
  assert.match(brief, /Any nonzero continuation outcome is a stop\./);
  assert.match(
    brief,
    /run `build prepare` and all required `verify commands` again for the new head/,
  );
  assert.match(brief, /never reuse pre-sync evidence/);
  assert.match(
    brief,
    /Never use raw Git merge, rebase, staging, commit, abort, or force push to resolve a conflict/,
  );
  assert.match(
    brief,
    /The only exceptions are .*the guarded base-conflict recovery above/,
  );
  assert.doesNotMatch(brief, /a conflict is blocked after a guarded abort/);
});

for (const skill of [
  "triage",
  "plan-epic",
  "check-epic-plan",
  "build",
  "review",
  "heal-ci",
  "ship",
  "orchestrate",
]) {
  test(`validator prevents ${skill} from restoring nested agent dispatch`, async () => {
    const directory = await mkdtemp(
      path.join(os.tmpdir(), "pipeline-launcher-contract-"),
    );
    try {
      const copy = path.join(directory, "plugin");
      await cp(plugin, copy, { recursive: true });
      const file = path.join(copy, "skills", skill, "SKILL.md");
      const source = await readFile(file, "utf8");
      assert.match(source, /allowed-tools: Bash\n/);
      await writeFile(
        file,
        source.replace("allowed-tools: Bash\n", "allowed-tools: Agent\n"),
      );
      const result = spawnSync(
        process.execPath,
        [path.join(copy, "scripts/validate-plugin.mjs")],
        {
          encoding: "utf8",
          env: { PATH: process.env.PATH },
        },
      );
      assert.equal(result.status, 1, result.stdout);
      assert.match(result.stderr, /launcher|launchers/);
    } finally {
      await rm(directory, { recursive: true });
    }
  });
}

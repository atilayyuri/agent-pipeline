import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const plugin = fileURLToPath(new URL("../", import.meta.url));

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

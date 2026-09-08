import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const plugin = fileURLToPath(new URL("../", import.meta.url));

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

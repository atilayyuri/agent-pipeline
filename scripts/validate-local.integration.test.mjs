import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import test from "node:test";
import { fileURLToPath } from "node:url";

test("validates a representative CLI test edit end to end in under three minutes", () => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const started = performance.now();
  const result = spawnSync("pnpm", ["validate:local"], {
    cwd: root,
    env: {
      ...process.env,
      AGENT_PIPELINE_CHANGED_FILES: JSON.stringify([
        "packages/cli/test/outcome.test.ts",
      ]),
    },
    encoding: "utf8",
    maxBuffer: 8 * 1024 * 1024,
    timeout: 180_000,
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.ok(performance.now() - started < 180_000);
  const report = JSON.parse(
    readFileSync(
      new URL(
        "../packages/cli/test/.work/local-validation-timings.json",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  assert.equal(report.mode, "related");
  const vitest = JSON.parse(
    readFileSync(
      new URL(
        "../packages/cli/test/.work/vitest-results.json",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  assert.equal(vitest.success, true);
  assert.equal(vitest.testResults.length, 1);
  assert.ok(vitest.testResults[0].name.endsWith("/test/outcome.test.ts"));
  console.log(`Local verification: ${report.durationMs} ms`);
});

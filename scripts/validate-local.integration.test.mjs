import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { availableParallelism } from "node:os";
import test from "node:test";
import { fileURLToPath } from "node:url";

test("validates a representative CLI edit end to end and reports timing", () => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  // Small CI runners already execute all integrations in the full test step.
  const sourceBenchmark = availableParallelism() >= 6;
  const file = sourceBenchmark
    ? "packages/cli/src/version.ts"
    : "packages/cli/test/outcome.test.ts";
  const result = spawnSync("pnpm", ["validate:local"], {
    cwd: root,
    env: {
      ...process.env,
      AGENT_PIPELINE_CHANGED_FILES: JSON.stringify([file]),
    },
    encoding: "utf8",
    maxBuffer: 8 * 1024 * 1024,
    timeout: 900_000,
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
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
  if (sourceBenchmark) {
    const integrations = readdirSync(
      new URL("../packages/cli/test/", import.meta.url),
    ).filter((name) => name.endsWith(".integration.test.ts"));
    assert.ok(integrations.length > 0);
    for (const name of integrations) {
      assert.ok(
        vitest.testResults.some((result) =>
          result.name.endsWith(`/test/${name}`),
        ),
        `Source verification omitted ${name}`,
      );
    }
  } else {
    assert.equal(vitest.testResults.length, 1);
    assert.ok(vitest.testResults[0].name.endsWith("/test/outcome.test.ts"));
  }
  // The three-minute target is reported, not asserted, on shared hosts.
  console.log(`Local verification for ${file}: ${report.durationMs} ms`);
});

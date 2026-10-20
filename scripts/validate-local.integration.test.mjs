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
import { availableParallelism, tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

test("local validation without the inventory invokes the full validator and reports the fallback", () => {
  const root = realpathSync(
    mkdtempSync(path.join(tmpdir(), "pipeline-validation-fallback-")),
  );
  try {
    mkdirSync(path.join(root, "scripts"));
    const script = path.join(root, "scripts", "validate-local.mjs");
    copyFileSync(new URL("./validate-local.mjs", import.meta.url), script);
    const bin = path.join(root, "bin");
    mkdirSync(bin);
    const pnpm = path.join(bin, "pnpm");
    writeFileSync(
      pnpm,
      `#!${process.execPath}\nconsole.log("Full validator invoked: " + JSON.stringify(process.argv.slice(2)));\n`,
    );
    chmodSync(pnpm, 0o755);
    const env = { ...process.env, PATH: bin };
    delete env.AGENT_PIPELINE_CHANGED_FILES;
    const result = spawnSync(process.execPath, [script], {
      cwd: root,
      env,
      encoding: "utf8",
      timeout: 30_000,
    });
    if (result.error) throw result.error;
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.match(
      result.stdout,
      /AGENT_PIPELINE_CHANGED_FILES is absent; falling back to full validation/,
    );
    assert.ok(result.stdout.includes('Full validator invoked: ["validate"]'));
    const report = JSON.parse(
      readFileSync(
        path.join(
          root,
          "packages/cli/test/.work/local-validation-timings.json",
        ),
        "utf8",
      ),
    );
    assert.equal(report.mode, "full");
    assert.deepEqual(
      report.steps.map((step) => step.argv),
      [["pnpm", "validate"]],
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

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

import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const reportPath = path.join(
  root,
  "packages/cli/test/.work/validation-timings.json",
);
const steps = [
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
];
const report = {
  machine: {
    platform: process.platform,
    architecture: process.arch,
    node: process.version,
    cpu: os.cpus()[0]?.model,
    logicalCpus: os.availableParallelism(),
    loadAverage: os.loadavg(),
  },
  startedAt: new Date().toISOString(),
  steps: [],
  slowestTestFiles: [],
};

for (const step of steps) {
  const started = performance.now();
  const result = spawnSync("pnpm", [step], {
    cwd: root,
    stdio: "inherit",
  });
  const durationMs = Math.round(performance.now() - started);
  report.steps.push({ command: `pnpm ${step}`, durationMs });
  console.log(`[validate] pnpm ${step}: ${durationMs} ms`);
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(
      `pnpm ${step} failed (${result.signal ?? result.status ?? "unknown status"})`,
    );
  }
  if (step === "test") {
    const results = JSON.parse(
      readFileSync(
        path.join(root, "packages/cli/test/.work/vitest-results.json"),
        "utf8",
      ),
    );
    report.slowestTestFiles = results.testResults
      .map((file) => ({
        file: path.relative(root, file.name),
        durationMs: file.endTime - file.startTime,
      }))
      .sort((left, right) => right.durationMs - left.durationMs)
      .slice(0, 10);
    report.tests = {
      total: results.numTotalTests,
      passed: results.numPassedTests,
      pending: results.numPendingTests,
      files: results.testResults.length,
    };
  }
}

mkdirSync(path.dirname(reportPath), { recursive: true });
writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
console.log(`[validate] Timings: ${path.relative(root, reportPath)}`);
console.table(report.slowestTestFiles);

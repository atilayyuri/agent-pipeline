import { availableParallelism } from "node:os";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    maxWorkers: Math.min(6, availableParallelism()),
    testTimeout: 15_000,
    globalSetup: ["./test/global-setup.ts"],
    reporters: ["default", "json"],
    outputFile: { json: "./test/.work/vitest-results.json" },
  },
});

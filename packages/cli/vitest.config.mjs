import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    maxWorkers: 4,
    testTimeout: 15_000,
    globalSetup: ["./test/global-setup.ts"],
    reporters: ["default", "json"],
    outputFile: { json: "./test/.work/vitest-results.json" },
  },
});

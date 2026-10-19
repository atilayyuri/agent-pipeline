import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globalSetup: ["./test/global-setup.ts"],
    reporters: ["default", "json"],
    outputFile: { json: "./test/.work/vitest-results.json" },
  },
});

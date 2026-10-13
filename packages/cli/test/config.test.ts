import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import {
  parseConfigText,
  pipelineConfigJsonSchema,
  PipelineConfigSchema,
} from "../src/config.js";
import { OutcomeError } from "../src/outcome.js";
import { CLI_VERSION } from "../src/version.js";
import { testConfig } from "./helpers.js";

describe("configuration", () => {
  it("accepts a complete strict adapter", () => {
    expect(PipelineConfigSchema.parse(testConfig()).schemaVersion).toBe(1);
    expect(testConfig().pipelineVersion).toBe(CLI_VERSION);
  });

  it("rejects unknown keys and duplicate YAML keys", () => {
    expect(() =>
      parseConfigText(`schemaVersion: 1\nschemaVersion: 1\n`, "duplicate.yml"),
    ).toThrow(OutcomeError);
    expect(() =>
      PipelineConfigSchema.parse({ ...testConfig(), unexpected: true }),
    ).toThrow();
  });

  it("rejects legacy shell commands and overlapping autonomous roles", () => {
    expect(() =>
      PipelineConfigSchema.parse({
        ...testConfig(),
        commands: { test: { run: "npm test" } },
      }),
    ).toThrow();
    const config = testConfig();
    expect(() =>
      PipelineConfigSchema.parse({
        ...config,
        roles: {
          ...config.roles,
          reviewers: ["builder"],
        },
      }),
    ).toThrow(/actor may hold only one/i);
  });

  it("requires trusted setup inputs and rejects unenforced sandbox claims", () => {
    const config = testConfig();
    expect(() =>
      PipelineConfigSchema.parse({
        ...config,
        worktreeSetup: { run: ["tool", "setup"] },
      }),
    ).toThrow();
    for (const claim of ["allowNetwork", "allowLifecycleScripts"]) {
      expect(() =>
        PipelineConfigSchema.parse({
          ...config,
          worktreeSetup: {
            run: ["tool", "setup"],
            paths: ["lockfile"],
            [claim]: false,
          },
        }),
      ).toThrow();
    }
    expect(
      PipelineConfigSchema.parse({
        ...config,
        worktreeSetup: { run: ["tool", "setup"], paths: ["lockfile"] },
      }).worktreeSetup,
    ).toEqual({
      run: ["tool", "setup"],
      paths: ["lockfile"],
      timeoutSeconds: 900,
    });
  });

  it("exports both runtime and package JSON Schema", async () => {
    const file = JSON.parse(
      await readFile("config.schema.json", "utf8"),
    ) as unknown;
    expect(file).toEqual(pipelineConfigJsonSchema);
  });
});

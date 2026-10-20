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
  it("accepts explicit reading sources with a default main ref and no implicit reading", () => {
    expect(testConfig()).not.toHaveProperty("readFirst");
    expect(testConfig()).not.toHaveProperty("externalSpecifications");
    expect(
      PipelineConfigSchema.parse({
        ...testConfig(),
        readFirst: ["AGENTS.md", ".github/copilot-instructions.md"],
        externalSpecifications: [
          { repository: "owner/spec", paths: ["docs/STATUS.md"] },
        ],
      }),
    ).toMatchObject({
      readFirst: ["AGENTS.md", ".github/copilot-instructions.md"],
      externalSpecifications: [
        { repository: "owner/spec", ref: "main", paths: ["docs/STATUS.md"] },
      ],
    });
  });

  it.each([
    "/absolute",
    "../outside",
    "docs/../outside",
    ".git/config",
    "a//b",
    "a\\b",
    "a?ref=other",
    "a\nb",
    "C:/outside",
  ])("rejects unsafe reading paths: %j", (file) => {
    for (const setting of [
      { readFirst: [file] },
      { externalSpecifications: [{ repository: "owner/spec", paths: [file] }] },
    ]) {
      expect(() =>
        PipelineConfigSchema.parse({ ...testConfig(), ...setting }),
      ).toThrow();
    }
  });

  it.each([
    { readFirst: [] },
    { readFirst: ["AGENTS.md", "AGENTS.md"] },
    { externalSpecifications: [] },
    {
      externalSpecifications: [
        { repository: "https://github.com/owner/spec", paths: ["a"] },
      ],
    },
    { externalSpecifications: [{ repository: "owner/spec", paths: [] }] },
    {
      externalSpecifications: [
        { repository: "owner/spec", ref: "", paths: ["a"] },
      ],
    },
    {
      externalSpecifications: [
        { repository: "owner/spec", paths: ["a"], token: "not-allowed" },
      ],
    },
    {
      externalSpecifications: [
        { repository: "owner/spec", paths: ["a"] },
        { repository: "OWNER/SPEC", paths: ["b"] },
      ],
    },
  ])("rejects malformed reading declarations: %j", (setting) => {
    expect(() =>
      PipelineConfigSchema.parse({ ...testConfig(), ...setting }),
    ).toThrow();
  });

  it("accepts a complete strict adapter", () => {
    expect(PipelineConfigSchema.parse(testConfig()).schemaVersion).toBe(1);
    expect(testConfig().pipelineVersion).toBe(CLI_VERSION);
  });

  it("defaults durable retry budgets independently and accepts positive overrides", () => {
    expect(testConfig().retryBudgets).toEqual({
      repairRounds: 3,
      machineryLaps: 3,
    });
    expect(
      PipelineConfigSchema.parse({
        ...testConfig(),
        retryBudgets: { repairRounds: 5 },
      }).retryBudgets,
    ).toEqual({ repairRounds: 5, machineryLaps: 3 });
  });

  it("defaults the lane cap and accepts independent repository worker limits", () => {
    expect(testConfig().spendLimits).toEqual({ laneAiCredits: 2_000 });
    expect(
      PipelineConfigSchema.parse({
        ...testConfig(),
        spendLimits: {
          laneAiCredits: 10_000,
          builderAiCredits: 2_000,
          reviewerAiCredits: 300,
        },
      }).spendLimits,
    ).toEqual({
      laneAiCredits: 10_000,
      builderAiCredits: 2_000,
      reviewerAiCredits: 300,
    });
    expect(
      PipelineConfigSchema.parse({
        ...testConfig(),
        spendLimits: { builderAiCredits: 30 },
      }).spendLimits.laneAiCredits,
    ).toBe(2_000);
  });

  it.each([0, -1, "2000", null, Infinity, NaN])(
    "rejects invalid lane spend caps: %j",
    (limit) => {
      expect(() =>
        PipelineConfigSchema.parse({
          ...testConfig(),
          spendLimits: { laneAiCredits: limit },
        }),
      ).toThrow();
    },
  );

  it.each([0, -1, 29, "30", null, Infinity])(
    "rejects unsupported worker credit limits: %j",
    (limit) => {
      for (const key of ["builderAiCredits", "reviewerAiCredits"]) {
        expect(() =>
          PipelineConfigSchema.parse({
            ...testConfig(),
            spendLimits: { [key]: limit },
          }),
        ).toThrow();
      }
    },
  );

  it.each([0, -1, 1.5, "3", null, Number.MAX_SAFE_INTEGER + 1])(
    "rejects invalid retry limits: %j",
    (limit) => {
      for (const key of ["repairRounds", "machineryLaps"]) {
        expect(() =>
          PipelineConfigSchema.parse({
            ...testConfig(),
            retryBudgets: { [key]: limit },
          }),
        ).toThrow();
      }
    },
  );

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

  it("accepts an optional formatter independently of verification commands", () => {
    const config = testConfig();
    expect(config.formatOnCommit).toBeUndefined();
    const formatted = PipelineConfigSchema.parse({
      ...config,
      formatOnCommit: { run: ["formatter", "--write"] },
    });
    expect(formatted.formatOnCommit).toEqual({
      run: ["formatter", "--write"],
      timeoutSeconds: 900,
    });
    expect(formatted.commands).toEqual(config.commands);
    expect(
      PipelineConfigSchema.parse({
        ...config,
        formatOnCommit: { run: ["formatter"], timeoutSeconds: 120 },
      }).formatOnCommit?.timeoutSeconds,
    ).toBe(120);
  });

  it.each([
    null,
    {},
    { run: "formatter --write" },
    { run: [] },
    { run: [""] },
    { run: [42] },
    { run: ["formatter"], timeoutSeconds: 0 },
    { run: ["formatter"], timeoutSeconds: -1 },
    { run: ["formatter"], timeoutSeconds: 1.5 },
    { run: ["formatter"], timeoutSeconds: 86_401 },
    { run: ["formatter"], timeoutSeconds: "120" },
    { run: ["formatter"], paths: ["**"] },
    { run: ["formatter"], required: true },
    { run: ["formatter"], allowNetwork: false },
  ])("rejects malformed formatter declarations: %j", (formatOnCommit) => {
    expect(() =>
      PipelineConfigSchema.parse({
        ...testConfig(),
        formatOnCommit,
      }),
    ).toThrow();
  });
});

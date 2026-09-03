import { describe, expect, it } from "vitest";
import { classifyTier, type TierInput } from "../src/tier.js";
import { PipelineConfigSchema } from "../src/config.js";
import { testConfig } from "./helpers.js";

function input(overrides: Partial<TierInput> = {}): TierInput {
  return {
    enabled: true,
    namespace: "general",
    applicable: ["general"],
    files: ["README.md"],
    changedLines: 4,
    maxFiles: 3,
    maxLines: 40,
    controlPlane: false,
    highRisk: false,
    neverTrivial: [],
    ...overrides,
  };
}

describe("review tier", () => {
  it("routes a small, low-risk diff to the trivial tier", () => {
    const decision = classifyTier(input());
    expect(decision.tier).toBe("trivial");
    expect(decision.namespace).toBe("general");
  });

  it("stays full when the tier is not enabled", () => {
    const decision = classifyTier(input({ enabled: false }));
    expect(decision.tier).toBe("full");
    expect(decision.reasons[0]).toContain("not enabled");
  });

  it("stays full when the namespace is not declared", () => {
    expect(classifyTier(input({ namespace: undefined })).tier).toBe("full");
    expect(classifyTier(input({ namespace: "" })).tier).toBe("full");
  });

  it("stays full when the diff does not touch the trivial namespace", () => {
    const decision = classifyTier(input({ applicable: ["backend"] }));
    expect(decision.tier).toBe("full");
    expect(decision.reasons.join(" ")).toContain("does not touch");
  });

  it("stays full on a control-plane or high-risk path", () => {
    expect(classifyTier(input({ controlPlane: true })).tier).toBe("full");
    expect(classifyTier(input({ highRisk: true })).tier).toBe("full");
  });

  it("stays full on a never-trivial path", () => {
    const decision = classifyTier(
      input({
        files: ["db/0001_init.sql"],
        neverTrivial: ["**/*.sql"],
      }),
    );
    expect(decision.tier).toBe("full");
    expect(decision.reasons.join(" ")).toContain("never-trivial");
  });

  it("stays full over the file and line limits", () => {
    expect(classifyTier(input({ files: ["a", "b", "c", "d"] })).tier).toBe(
      "full",
    );
    expect(classifyTier(input({ changedLines: 41 })).tier).toBe("full");
    // Exactly at the limit is still trivial; the bound is inclusive.
    expect(classifyTier(input({ changedLines: 40 })).tier).toBe("trivial");
    expect(classifyTier(input({ files: ["a", "b", "c"] })).tier).toBe(
      "trivial",
    );
  });

  it("stays full when the changed-line count could not be read", () => {
    // An unreadable count must never read as the smallest possible diff.
    const decision = classifyTier(input({ changedLines: undefined }));
    expect(decision.tier).toBe("full");
    expect(decision.reasons.join(" ")).toContain("could not be read");
  });

  it("reports every disqualifier, not just the first", () => {
    const decision = classifyTier(
      input({
        controlPlane: true,
        highRisk: true,
        files: ["a", "b", "c", "d", "e"],
        changedLines: 900,
      }),
    );
    expect(decision.tier).toBe("full");
    expect(decision.reasons.length).toBeGreaterThanOrEqual(4);
  });
});

describe("trivial tier configuration", () => {
  it("defaults to disabled, so upgrading the CLI never lightens a gate", () => {
    const config = PipelineConfigSchema.parse(testConfig());
    expect(config.trivialTier.enabled).toBe(false);
    expect(config.trivialTier.maxFiles).toBe(3);
    expect(config.trivialTier.maxLines).toBe(40);
  });

  it("refuses an enabled tier that names no namespace", () => {
    expect(() =>
      PipelineConfigSchema.parse({
        ...testConfig(),
        trivialTier: { enabled: true },
      }),
    ).toThrow();
  });

  it("refuses a trivial namespace that is not a declared review namespace", () => {
    expect(() =>
      PipelineConfigSchema.parse({
        ...testConfig(),
        trivialTier: { enabled: true, namespace: "nonexistent" },
      }),
    ).toThrow();
  });

  it("accepts an enabled tier naming a declared namespace", () => {
    const config = PipelineConfigSchema.parse({
      ...testConfig(),
      trivialTier: { enabled: true, namespace: "source" },
    });
    expect(config.trivialTier.namespace).toBe("source");
  });
});

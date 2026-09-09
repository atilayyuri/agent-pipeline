import { describe, expect, it } from "vitest";
import {
  parseWorkerModelOverride,
  selectWorkerModel,
} from "../src/runtime-policy.js";
import { UserConfigSchema } from "../src/user-config.js";

describe("task-aware runtime policy", () => {
  const policy = {
    claude: {
      defaults: { model: "sonnet", effort: "high" as const },
      roles: { reviewer: { effort: "xhigh" as const } },
    },
  };

  it("defaults bounded managed work to capable high-reasoning models", () => {
    expect(selectWorkerModel("claude", "builder")).toEqual({
      model: "sonnet",
      effort: "high",
    });
    expect(selectWorkerModel("copilot", "builder", policy)).toEqual({
      model: "gpt-5.6-terra",
      effort: "high",
    });
  });

  it("merges runtime, role, and task selections in precedence order", () => {
    expect(selectWorkerModel("claude", "builder", policy)).toEqual({
      model: "sonnet",
      effort: "high",
    });

    expect(selectWorkerModel("claude", "reviewer", policy)).toEqual({
      model: "sonnet",
      effort: "xhigh",
    });
    expect(
      selectWorkerModel("claude", "reviewer", policy, { model: "opus" }),
    ).toEqual({ model: "opus", effort: "xhigh" });
  });

  it("keeps omitted task fields absent until policy selection", () => {
    expect(parseWorkerModelOverride({ model: "opus" })).toEqual({
      model: "opus",
    });
    expect(
      selectWorkerModel(
        "claude",
        "reviewer",
        policy,
        parseWorkerModelOverride({ model: "opus" }),
      ),
    ).toEqual({ model: "opus", effort: "xhigh" });
  });

  it.each([
    { model: "" },
    { model: "--allow-all" },
    { model: "gemini-3.8-flash" },
    { model: "GEMINI_FLASH" },
    { model: "model\n--allow-all" },
    { effort: "cheap" },
    { effort: "medium" },
    { effort: "low" },
    { fallback: "silent" },
  ])("rejects malformed explicit selections: %j", (selection) => {
    expect(() =>
      selectWorkerModel("claude", "builder", policy, selection),
    ).toThrow();
  });

  it("validates user policy and rejects unknown roles and runtimes", () => {
    const base = { schemaVersion: 1, orchestrator: "human" };
    expect(
      UserConfigSchema.parse({ ...base, runtimePolicy: policy }).runtimePolicy,
    ).toEqual(policy);
    for (const runtimePolicy of [
      { codex: {} },
      { claude: { roles: { mystery: { model: "sonnet" } } } },
      { copilot: { defaults: { effort: "cheap" } } },
    ]) {
      expect(
        UserConfigSchema.safeParse({ ...base, runtimePolicy }).success,
      ).toBe(false);
    }
  });
});

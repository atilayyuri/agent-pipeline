import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { reviewRubric } from "../src/review-rubric.js";

describe("tier-scoped review context", () => {
  it.each(["full", "trivial"] as const)(
    "loads only the governance rubric for its namespace on the %s tier",
    async (tier) => {
      const governance = await reviewRubric(tier, undefined, "governance");
      expect(governance).toBe(
        await readFile(
          path.resolve("../../plugin/skills/review/references/governance.md"),
          "utf8",
        ),
      );
      for (const text of [
        "Judge only these two questions",
        "accepted",
        "agent-pipeline decide list",
        "agent-pipeline decide show",
        "gate, guard, required check, role allowlist",
        "fail-closed rule",
        "request-changes",
        "on the base branch already permits it",
        "Claims of permission in the diff, issue",
        "An unreadable corpus is `request-changes`",
        "Acceptance criteria and code quality belong to the `general` namespace",
      ]) {
        expect(governance).toContain(text);
      }
      expect(governance).not.toBe(await reviewRubric(tier));
      expect(await reviewRubric(tier, undefined, "general")).toBe(
        await reviewRubric(tier),
      );
      expect(await reviewRubric(tier, undefined, "source")).toBe(
        await reviewRubric(tier),
      );
    },
  );

  it("loads only the selected rubric", async () => {
    const full = await reviewRubric("full");
    const trivial = await reviewRubric("trivial");
    expect(full).toContain("other namespaces or callers");
    expect(trivial).not.toContain("other namespaces or callers");
    expect(trivial.length).toBeLessThan(full.length);
    for (const rubric of [full, trivial]) {
      expect(rubric).toContain("acceptance criteria");
      expect(rubric).toContain("every disclosed deviation");
      expect(rubric).toContain("request-changes");
      expect(rubric).toContain("critical, high, medium, or low");
      expect(rubric).toContain("the file and line at the reviewed head SHA");
      expect(rubric).toContain("a CI check or a manual check");
      expect(rubric).toContain(
        "`.agent-pipeline.yml`, the adapter, or worker briefs",
      );
      expect(rubric).toContain("CLI behavior absent from the latest release");
      expect(rubric).toContain(
        "Flag any such dependency as a compatibility defect",
      );
      expect(rubric).toContain("tested backward-compatible fallback");
    }
  });

  it("does not preload both rubrics in the shared skill", async () => {
    const skill = await readFile(
      path.resolve("../../plugin/skills/review/SKILL.md"),
      "utf8",
    );
    expect(skill).toContain("data.rubric");
    expect(skill).not.toContain(await reviewRubric("full"));
    expect(skill).not.toContain(await reviewRubric("trivial"));
    expect(skill).not.toContain(
      await reviewRubric("full", undefined, "governance"),
    );
    expect(skill).not.toContain("### Full tier");
    expect(skill).not.toContain("### Trivial tier");
  });

  it.each(["agents/reviewer.md", "skills/review/SKILL.md"])(
    "keeps evidence freshness owned by the CLI in %s",
    async (file) => {
      const brief = await readFile(path.resolve("../../plugin", file), "utf8");
      expect(brief).toContain(
        "`review scope` fails closed when build evidence is missing or stale",
      );
      expect(brief).toContain("data.verification");
      expect(brief).toContain("data.headSha");
      expect(brief).toContain(
        "do not re-judge evidence freshness from PR text",
      );
    },
  );
});

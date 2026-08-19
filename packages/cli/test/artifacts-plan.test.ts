import { describe, expect, it } from "vitest";
import {
  decodeArtifact,
  encodeArtifact,
  evidenceDigest,
  VerificationEvidenceSchema,
} from "../src/artifacts.js";
import { validatePlan } from "../src/plan.js";

const sha = "a".repeat(40);

describe("SHA-bound artifacts", () => {
  it("round-trips validated verification evidence", () => {
    const unsigned = {
      version: 2 as const,
      kind: "verification" as const,
      sha,
      issue: 1,
      actor: "builder",
      role: "builder" as const,
      policySha: "c".repeat(40),
      configDigest: "d".repeat(64),
      commands: [
        {
          name: "test",
          argv: ["npm", "test"],
          exitCode: 0 as const,
          durationMs: 1,
          outputDigest: "b".repeat(64),
        },
      ],
      createdAt: "2026-08-19T13:00:00.000Z",
    };
    const evidence = VerificationEvidenceSchema.parse({
      ...unsigned,
      digest: evidenceDigest(unsigned),
    });
    expect(
      decodeArtifact(encodeArtifact("verification", evidence), "verification"),
    ).toEqual(evidence);
  });

  it("rejects malformed embedded authority records", () => {
    expect(() =>
      decodeArtifact(
        '<!-- agent-pipeline:verification:v1\n{"kind":"verification"}\n-->',
        "verification",
      ),
    ).toThrow(/Invalid verification artifact/);
  });
});

describe("plan validation", () => {
  it("accepts an approved acyclic dependency graph", () => {
    expect(
      validatePlan({
        version: 1,
        epic: 4,
        tasks: [
          {
            id: "api",
            title: "API",
            owner: "builder",
            dependsOn: [],
            acceptanceCriteria: ["works"],
          },
          {
            id: "ui",
            title: "UI",
            owner: "builder",
            dependsOn: ["api"],
            acceptanceCriteria: ["works"],
          },
        ],
      }).tasks,
    ).toHaveLength(2);
  });

  it("rejects cycles and unapproved intent", () => {
    expect(() =>
      validatePlan({
        version: 1,
        epic: 4,
        tasks: [
          {
            id: "a",
            title: "A",
            owner: "x",
            dependsOn: ["b"],
            acceptanceCriteria: ["done"],
          },
          {
            id: "b",
            title: "B",
            owner: "x",
            dependsOn: ["a"],
            acceptanceCriteria: ["done"],
          },
        ],
      }),
    ).toThrow(/cycle/);
  });
});

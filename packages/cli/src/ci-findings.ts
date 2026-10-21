import { z } from "zod";
import type { GitHubAdapter, GitHubCheck } from "./github.js";
import { OutcomeError } from "./outcome.js";

export const CI_STEP_LOG_BYTE_CAP = 4_096;
export const CI_FINDINGS_BYTE_CAP = 32_768;

export const CiStepLogSchema = z.object({
  jobId: z.number().int().positive(),
  jobName: z.string().min(1),
  stepNumber: z.number().int().positive(),
  stepName: z.string().min(1),
  log: z
    .string()
    .min(1)
    .refine(
      (value) => Buffer.byteLength(value, "utf8") <= CI_STEP_LOG_BYTE_CAP,
    ),
  truncated: z.boolean(),
});

export type CiStepLog = z.infer<typeof CiStepLogSchema>;

const checkIdentity = {
  id: z.number().int().positive(),
  name: z.string().min(1),
};
const presentCheckSchema = z
  .object({
    ...checkIdentity,
    state: z.literal("present"),
    runId: z.number().int().positive(),
    steps: z.array(CiStepLogSchema).min(1),
  })
  .refine((check) => check.steps.every((step) => step.jobId === check.id));
const unreadableCheckSchema = z.object({
  ...checkIdentity,
  state: z.literal("unreadable"),
  runId: z.number().int().positive().optional(),
  reason: z.string().min(1),
});
const sha = z.string().regex(/^[0-9a-f]{40}$/);

const ciFindingsSchema = z.discriminatedUnion("state", [
  z.object({
    state: z.literal("present"),
    sha,
    failures: z.array(presentCheckSchema).min(1),
  }),
  z.object({
    state: z.literal("empty"),
    sha,
    failures: z.tuple([]),
  }),
  z.object({
    state: z.literal("unreadable"),
    sha,
    reason: z.string().min(1),
    omittedChecks: z.number().int().nonnegative().optional(),
    failures: z.array(
      z.discriminatedUnion("state", [
        presentCheckSchema,
        unreadableCheckSchema,
      ]),
    ),
  }),
]);

export const BuildCiFindingsSchema = ciFindingsSchema.refine(
  (findings) =>
    Buffer.byteLength(JSON.stringify(findings), "utf8") <= CI_FINDINGS_BYTE_CAP,
);

export type BuildCiFindings = z.infer<typeof BuildCiFindingsSchema>;

function capCiFindings(findings: BuildCiFindings): BuildCiFindings {
  if (
    Buffer.byteLength(JSON.stringify(findings), "utf8") <= CI_FINDINGS_BYTE_CAP
  )
    return findings;
  const bounded = {
    state: "unreadable" as const,
    sha: findings.sha,
    reason: `CI findings exceeded the ${CI_FINDINGS_BYTE_CAP}-byte JSON cap; omitted diagnostics are unavailable`,
    omittedChecks: 0,
    failures: [...findings.failures],
  };
  while (
    Buffer.byteLength(JSON.stringify(bounded), "utf8") > CI_FINDINGS_BYTE_CAP
  ) {
    bounded.failures.pop();
    bounded.omittedChecks += 1;
  }
  return BuildCiFindingsSchema.parse(bounded);
}

export function latestChecks(
  checks: readonly GitHubCheck[],
): Map<string, GitHubCheck> {
  const result = new Map<string, GitHubCheck>();
  for (const check of checks) {
    const current = result.get(check.name);
    if (current === undefined || check.id > current.id)
      result.set(check.name, check);
  }
  return result;
}

function unreadableReason(error: unknown): string {
  if (
    !(error instanceof OutcomeError) ||
    ![
      "TRANSIENT",
      "UNAUTHORIZED",
      "NOT_FOUND",
      "GITHUB_FAILURE",
      "MALFORMED",
      "COMMAND_FAILED",
      "OUTPUT_LIMIT",
    ].includes(error.outcome.code)
  ) {
    throw error;
  }
  return `${error.outcome.code}: ${error.message}`;
}

export async function readBuildCiFindings(
  github: GitHubAdapter,
  headSha: string,
): Promise<BuildCiFindings> {
  let checks: GitHubCheck[];
  try {
    checks = [...latestChecks(await github.listChecks(headSha)).values()];
  } catch (error) {
    return capCiFindings({
      state: "unreadable",
      sha: headSha,
      reason: unreadableReason(error),
      failures: [],
    });
  }
  const failures: z.infer<typeof BuildCiFindingsSchema>["failures"][number][] =
    [];
  for (const check of checks) {
    if (
      check.status !== "completed" ||
      check.conclusion === "success" ||
      check.conclusion === "skipped" ||
      check.conclusion === "neutral"
    )
      continue;
    const identity = {
      id: check.id,
      name: check.name,
      ...(check.runId === undefined ? {} : { runId: check.runId }),
    };
    if (check.runId === undefined) {
      failures.push({
        ...identity,
        state: "unreadable",
        reason: "Failing check has no readable GitHub Actions run ID",
      });
      continue;
    }
    try {
      failures.push({
        ...identity,
        runId: check.runId,
        state: "present",
        steps: await github.failedWorkflowStepLogs(
          check.runId,
          headSha,
          check.id,
        ),
      });
    } catch (error) {
      failures.push({
        ...identity,
        state: "unreadable",
        reason: unreadableReason(error),
      });
    }
  }
  if (failures.length === 0)
    return { state: "empty", sha: headSha, failures: [] };
  const unreadable = failures.some((check) => check.state === "unreadable");
  return capCiFindings(
    ciFindingsSchema.parse({
      state: unreadable ? "unreadable" : "present",
      sha: headSha,
      ...(unreadable
        ? { reason: "Some failing checks or step logs could not be read" }
        : {}),
      failures,
    }),
  );
}

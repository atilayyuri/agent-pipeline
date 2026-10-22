import { createHash } from "node:crypto";
import { z } from "zod";
import { OutcomeError } from "./outcome.js";
import { WorkerUsageSchema } from "./usage.js";

const shaSchema = z.string().regex(/^[0-9a-f]{40}$/);
const digestSchema = z.string().regex(/^[0-9a-f]{64}$/);
const actorSchema = z.string().min(1);
const uuidSchema = z.string().uuid();
const timestampSchema = z.string().datetime({ offset: true });
const workerIdentitySchema = z
  .object({
    runId: uuidSchema,
    role: z.enum(["builder", "reviewer", "planner", "plan-checker"]),
  })
  .strict();

const evidenceCommandSchema = z
  .object({
    name: z.string().min(1),
    argv: z.array(z.string()).min(1),
    exitCode: z.literal(0),
    durationMs: z.number().int().nonnegative(),
    outputDigest: digestSchema,
  })
  .strict();

export const ReadingListSchema = z
  .object({
    sources: z
      .array(
        z
          .object({
            kind: z.enum(["repository", "external"]),
            repository: z.string().min(1),
            commitSha: shaSchema,
            files: z
              .array(
                z
                  .object({ path: z.string().min(1), digest: digestSchema })
                  .strict(),
              )
              .min(1),
          })
          .strict(),
      )
      .min(1),
    issue: z
      .object({
        number: z.number().int().positive(),
        bodyDigest: digestSchema,
        commentsDigest: digestSchema,
      })
      .strict(),
  })
  .strict();

export type ReadingList = z.infer<typeof ReadingListSchema>;

export const VerificationEvidenceSchema = z
  .object({
    version: z.literal(2),
    kind: z.literal("verification"),
    worker: workerIdentitySchema.optional(),
    sha: shaSchema,
    issue: z.number().int().positive(),
    actor: actorSchema,
    role: z.literal("builder"),
    policySha: shaSchema,
    configDigest: digestSchema,
    commands: z.array(evidenceCommandSchema),
    readingList: ReadingListSchema.optional(),
    createdAt: timestampSchema,
    digest: digestSchema,
  })
  .strict();

export type VerificationEvidence = z.infer<typeof VerificationEvidenceSchema>;

export const ReviewVerdictSchema = z
  .object({
    version: z.literal(2),
    kind: z.literal("review-verdict"),
    worker: workerIdentitySchema.optional(),
    sha: shaSchema,
    actor: actorSchema,
    role: z.literal("reviewer"),
    policySha: shaSchema,
    configDigest: digestSchema,
    namespace: z.string().regex(/^[a-z][a-z0-9-]{0,62}$/),
    verdict: z.enum(["approve", "request-changes"]),
    summary: z.string().min(1).max(10_000),
    readingList: ReadingListSchema.optional(),
    createdAt: timestampSchema,
  })
  .strict();

export type ReviewVerdict = z.infer<typeof ReviewVerdictSchema>;

export const BuildReviewVerdictSchema = z
  .object({
    sha: ReviewVerdictSchema.shape.sha,
    policySha: ReviewVerdictSchema.shape.policySha,
    configDigest: ReviewVerdictSchema.shape.configDigest,
    actor: ReviewVerdictSchema.shape.actor,
    namespace: ReviewVerdictSchema.shape.namespace,
    verdict: ReviewVerdictSchema.shape.verdict,
    untrustedSummary: ReviewVerdictSchema.shape.summary,
  })
  .strict();

export type BuildReviewVerdict = z.infer<typeof BuildReviewVerdictSchema>;

const branchNameSchema = z
  .string()
  .min(1)
  .max(255)
  .regex(/^[A-Za-z0-9._/-]+$/);

// A range binds code by content: `contentDigest` covers the normalized diff
// between `baseSha` and `headSha`, so a rebase that preserves the content keeps
// the digest and any change to the content changes it.
const commitRangeSchema = z
  .object({
    branch: branchNameSchema,
    baseSha: shaSchema,
    headSha: shaSchema,
    contentDigest: digestSchema,
  })
  .strict();

export type CommitRange = z.infer<typeof commitRangeSchema>;

export const RangeEvidenceSchema = z
  .object({
    version: z.literal(1),
    kind: z.literal("range-evidence"),
    worker: workerIdentitySchema.optional(),
    range: commitRangeSchema,
    issue: z.number().int().positive(),
    actor: actorSchema,
    role: z.literal("builder"),
    policySha: shaSchema,
    configDigest: digestSchema,
    commands: z.array(evidenceCommandSchema),
    readingList: ReadingListSchema.optional(),
    createdAt: timestampSchema,
    digest: digestSchema,
  })
  .strict();

export type RangeEvidence = z.infer<typeof RangeEvidenceSchema>;

export const RangeRecordSchema = z
  .object({
    version: z.literal(1),
    kind: z.literal("range-record"),
    worker: workerIdentitySchema.optional(),
    issue: z.number().int().positive(),
    range: commitRangeSchema,
    claimant: actorSchema,
    builder: actorSchema,
    laneNonce: uuidSchema,
    claimTokenNonce: uuidSchema,
    policySha: shaSchema,
    configDigest: digestSchema,
    evidenceDigest: digestSchema,
    createdAt: timestampSchema,
  })
  .strict();

export type RangeRecord = z.infer<typeof RangeRecordSchema>;

export const RangeVerdictSchema = z
  .object({
    version: z.literal(1),
    kind: z.literal("range-verdict"),
    worker: workerIdentitySchema.optional(),
    issue: z.number().int().positive(),
    range: commitRangeSchema,
    actor: actorSchema,
    role: z.literal("reviewer"),
    policySha: shaSchema,
    configDigest: digestSchema,
    namespace: ReviewVerdictSchema.shape.namespace,
    verdict: ReviewVerdictSchema.shape.verdict,
    summary: ReviewVerdictSchema.shape.summary,
    readingList: ReadingListSchema.optional(),
    createdAt: timestampSchema,
  })
  .strict();

export type RangeVerdict = z.infer<typeof RangeVerdictSchema>;

const legacyClaimRecordSchema = z
  .object({
    version: z.literal(2),
    kind: z.literal("claim"),
    action: z.enum(["acquire", "release"]),
    issue: z.number().int().positive(),
    actor: actorSchema,
    laneNonce: uuidSchema,
    tokenNonce: uuidSchema,
    createdAt: timestampSchema,
    expiresAt: timestampSchema,
    policySha: shaSchema,
    configDigest: digestSchema,
  })
  .strict();

export const ClaimRenewalRecordSchema = legacyClaimRecordSchema
  .extend({
    version: z.literal(3),
    action: z.literal("renew"),
    acquisitionCommentId: z.number().int().positive(),
    renewedAt: timestampSchema,
    previousExpiresAt: timestampSchema,
    renewalCount: z.number().int().positive(),
  })
  .strict();

export const ClaimRecordSchema = z.discriminatedUnion("version", [
  legacyClaimRecordSchema,
  ClaimRenewalRecordSchema,
]);

export type ClaimRecord = z.infer<typeof ClaimRecordSchema>;

export const BuildRecordSchema = z
  .object({
    version: z.literal(1),
    kind: z.literal("build-record"),
    worker: workerIdentitySchema.optional(),
    issue: z.number().int().positive(),
    sha: shaSchema,
    claimant: actorSchema,
    builder: actorSchema,
    laneNonce: uuidSchema,
    claimTokenNonce: uuidSchema,
    policySha: shaSchema,
    configDigest: digestSchema,
    evidenceDigest: digestSchema,
    createdAt: timestampSchema,
  })
  .strict();

export type BuildRecord = z.infer<typeof BuildRecordSchema>;

export const CiRerunSchema = z
  .object({
    version: z.literal(1),
    kind: z.literal("ci-rerun"),
    action: z.enum(["requested", "issued", "completed", "abandoned"]),
    pr: z.number().int().positive(),
    sha: shaSchema,
    runId: z.number().int().positive(),
    actor: actorSchema,
    tokenNonce: uuidSchema,
    attempt: z.number().int().positive(),
    runAttempt: z.number().int().positive().optional(),
    policySha: shaSchema,
    createdAt: timestampSchema,
  })
  .strict();

export const EpicPlanSchema = z
  .object({
    version: z.literal(1),
    kind: z.literal("epic-plan"),
    worker: workerIdentitySchema.optional(),
    epic: z.number().int().positive(),
    planner: actorSchema,
    plan: z.unknown(),
    planDigest: digestSchema,
    policySha: shaSchema,
    createdAt: timestampSchema,
  })
  .strict();

export const EpicApprovalSchema = z
  .object({
    version: z.literal(1),
    kind: z.literal("epic-approval"),
    epic: z.number().int().positive(),
    planDigest: digestSchema,
    approver: actorSchema,
    decision: z.enum(["approve", "reject"]),
    createdAt: timestampSchema,
  })
  .strict();

export const PlanVerdictSchema = z
  .object({
    version: z.literal(1),
    kind: z.literal("plan-verdict"),
    worker: workerIdentitySchema.optional(),
    epic: z.number().int().positive(),
    planDigest: digestSchema,
    checker: actorSchema,
    verdict: z.literal("valid"),
    createdAt: timestampSchema,
  })
  .strict();

export const EpicChildSchema = z
  .object({
    version: z.literal(1),
    kind: z.literal("epic-child"),
    epic: z.number().int().positive(),
    taskId: z.string().regex(/^[a-z][a-z0-9-]{0,62}$/),
    planDigest: digestSchema,
    actor: actorSchema,
    createdAt: timestampSchema,
  })
  .strict();

export type EpicChild = z.infer<typeof EpicChildSchema>;

export const EpicChildrenSchema = z
  .object({
    version: z.literal(1),
    kind: z.literal("epic-children"),
    epic: z.number().int().positive(),
    planDigest: digestSchema,
    actor: actorSchema,
    children: z
      .array(
        z
          .object({
            taskId: z.string().regex(/^[a-z][a-z0-9-]{0,62}$/),
            issue: z.number().int().positive(),
          })
          .strict(),
      )
      .min(1),
    createdAt: timestampSchema,
  })
  .strict();

export type EpicChildren = z.infer<typeof EpicChildrenSchema>;

export const DeploymentRecordSchema = z
  .object({
    version: z.literal(2),
    kind: z.literal("deployment"),
    pr: z.number().int().positive(),
    sha: shaSchema,
    actor: actorSchema,
    policySha: shaSchema,
    configDigest: digestSchema,
    deploymentId: z.number().int().positive(),
    statusId: z.number().int().positive(),
    artifactId: z.string().regex(/^(?:[^\s]+@)?sha256:[0-9a-f]{64}$/),
    environment: z.string().min(1),
    status: z.literal("healthy"),
    evidence: z.array(z.string().min(1)),
    createdAt: timestampSchema,
  })
  .strict();

export const ReleaseAuthorizationSchema = z
  .object({
    version: z.literal(2),
    kind: z.literal("release-authorization"),
    pr: z.number().int().positive(),
    sha: shaSchema,
    actor: actorSchema,
    policySha: shaSchema,
    configDigest: digestSchema,
    deploymentId: z.number().int().positive(),
    statusId: z.number().int().positive(),
    environment: z.string().min(1),
    artifactId: z.string().regex(/^(?:[^\s]+@)?sha256:[0-9a-f]{64}$/),
    decision: z.enum(["authorize", "revoke"]),
    createdAt: timestampSchema,
  })
  .strict();

/**
 * A handoff pack. `proven` is derived by the verb from the repository and the
 * board; `assertedDigest` binds the prose half so that editing it after sealing
 * is detectable rather than silent.
 */
export const HandoffPackSchema = z
  .object({
    version: z.literal(1),
    kind: z.literal("handoff"),
    issue: z.number().int().positive(),
    actor: actorSchema,
    createdAt: timestampSchema,
    proven: z
      .object({
        issueState: z.string().min(1),
        issueLabels: z.array(z.string().min(1)),
        pr: z
          .object({
            number: z.number().int().positive(),
            state: z.string().min(1),
            isDraft: z.boolean(),
            headSha: shaSchema,
          })
          .strict()
          .optional(),
        branch: z.string().min(1).optional(),
        headSha: shaSchema.optional(),
        treeClean: z.boolean(),
        unreachable: z
          .array(
            z.discriminatedUnion("reason", [
              z
                .object({
                  reason: z.literal("uncommitted-tracked-files"),
                  paths: z.array(z.string().min(1)).min(1),
                })
                .strict(),
              z
                .object({
                  reason: z.literal("head-not-on-remote"),
                  commit: shaSchema,
                })
                .strict(),
            ]),
          )
          .min(1)
          .optional(),
      })
      .strict(),
    assertedDigest: digestSchema,
    policySha: shaSchema,
    configDigest: digestSchema,
  })
  .strict();

export type HandoffPack = z.infer<typeof HandoffPackSchema>;

export const HandoffClaimSchema = z
  .object({
    version: z.literal(1),
    kind: z.literal("handoff-claim"),
    issue: z.number().int().positive(),
    packCommentId: z.number().int().positive(),
    actor: actorSchema,
    nonce: z
      .string()
      .length(8)
      .regex(/^[0-9a-f]{8}$/),
    createdAt: timestampSchema,
  })
  .strict();

export type HandoffClaim = z.infer<typeof HandoffClaimSchema>;

export const RetryStageSchema = z
  .object({
    version: z.literal(1),
    kind: z.literal("retry-stage"),
    issue: z.number().int().positive(),
    stageId: uuidSchema,
    actor: actorSchema,
    role: z.enum([
      "triager",
      "planner",
      "plan-checker",
      "builder",
      "reviewer",
      "ci-healer",
      "shipper",
    ]),
    status: z.enum(["running", "completed", "machinery-failed", "stopped"]),
    code: z.string().min(1).max(100).optional(),
    createdAt: timestampSchema,
  })
  .strict();

export type RetryStage = z.infer<typeof RetryStageSchema>;

export const StageUsageSchema = RetryStageSchema.pick({
  version: true,
  issue: true,
  stageId: true,
  actor: true,
  role: true,
  createdAt: true,
})
  .extend({
    kind: z.literal("stage-usage"),
    usage: WorkerUsageSchema.catch(() => ({
      source: "runtime" as const,
      aiCredits: {
        state: "unreadable" as const,
        reason: "Stored stage usage is malformed",
      },
    })),
  })
  .strict();

export const RetryResetSchema = z
  .object({
    version: z.literal(1),
    kind: z.literal("retry-reset"),
    issue: z.number().int().positive(),
    actor: actorSchema,
    reason: z.string().trim().min(1).max(2_000),
    createdAt: timestampSchema,
  })
  .strict();

export const artifactSchemas = {
  verification: VerificationEvidenceSchema,
  handoff: HandoffPackSchema,
  "handoff-claim": HandoffClaimSchema,
  "review-verdict": ReviewVerdictSchema,
  claim: ClaimRecordSchema,
  "build-record": BuildRecordSchema,
  "ci-rerun": CiRerunSchema,
  "epic-plan": EpicPlanSchema,
  "epic-approval": EpicApprovalSchema,
  "plan-verdict": PlanVerdictSchema,
  "epic-child": EpicChildSchema,
  "epic-children": EpicChildrenSchema,
  deployment: DeploymentRecordSchema,
  "release-authorization": ReleaseAuthorizationSchema,
  "range-record": RangeRecordSchema,
  "range-evidence": RangeEvidenceSchema,
  "range-verdict": RangeVerdictSchema,
  "retry-stage": RetryStageSchema,
  "stage-usage": StageUsageSchema,
  "retry-reset": RetryResetSchema,
} as const;

export type ArtifactKind = keyof typeof artifactSchemas;

export function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function stableJson(value: unknown): string {
  const normalize = (entry: unknown): unknown => {
    if (Array.isArray(entry)) return entry.map(normalize);
    if (entry !== null && typeof entry === "object") {
      return Object.fromEntries(
        Object.entries(entry as Record<string, unknown>)
          .sort(([left], [right]) => left.localeCompare(right))
          .map(([key, nested]) => [key, normalize(nested)]),
      );
    }
    return entry;
  };
  return JSON.stringify(normalize(value));
}

export function evidenceDigest(
  value: Omit<VerificationEvidence, "digest">,
): string {
  return digest(stableJson(value));
}

export function rangeEvidenceDigest(
  value: Omit<RangeEvidence, "digest">,
): string {
  return digest(stableJson(value));
}

export function encodeArtifact<K extends ArtifactKind>(
  kind: K,
  value: unknown,
): string {
  const parsed = artifactSchemas[kind].parse(value);
  return `<!-- agent-pipeline:${kind}:v1\n${JSON.stringify(parsed)}\n-->`;
}

export function decodeArtifact<K extends ArtifactKind>(
  body: string,
  kind: K,
): z.infer<(typeof artifactSchemas)[K]> | undefined {
  const prefix = `<!-- agent-pipeline:${kind}:v1\n`;
  const start = body.indexOf(prefix);
  if (start === -1) return undefined;
  if (body.indexOf(prefix, start + prefix.length) !== -1) {
    throw new OutcomeError(
      "MALFORMED",
      `Multiple ${kind} artifacts in one comment`,
    );
  }
  const end = body.indexOf("\n-->", start + prefix.length);
  if (end === -1) {
    throw new OutcomeError("MALFORMED", `Unterminated ${kind} artifact`);
  }
  const serialized = body.slice(start + prefix.length, end);
  let value: unknown;
  try {
    value = JSON.parse(serialized);
  } catch {
    throw new OutcomeError("MALFORMED", `Invalid ${kind} artifact JSON`);
  }
  const parsed = artifactSchemas[kind].safeParse(value);
  if (!parsed.success) {
    throw new OutcomeError("MALFORMED", `Invalid ${kind} artifact`, {
      issues: parsed.error.issues,
    });
  }
  return parsed.data as z.infer<(typeof artifactSchemas)[K]>;
}

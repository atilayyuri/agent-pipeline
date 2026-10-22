import { randomUUID } from "node:crypto";
import {
  access,
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import YAML from "yaml";
import { rateLimitFromError } from "./rate-limit.js";
import {
  BuildRecordSchema,
  CiRerunSchema,
  ClaimRenewalRecordSchema,
  DeploymentRecordSchema,
  EpicApprovalSchema,
  EpicChildSchema,
  EpicChildrenSchema,
  EpicPlanSchema,
  OperatorLaneSchema,
  PlanVerdictSchema,
  RangeEvidenceSchema,
  RangeRecordSchema,
  RangeVerdictSchema,
  ReleaseAuthorizationSchema,
  ReviewVerdictSchema,
  RetryResetSchema,
  VerificationEvidenceSchema,
  decodeArtifact,
  digest,
  encodeArtifact,
  evidenceDigest,
  rangeEvidenceDigest,
  stableJson,
  type BuildRecord,
  type BuildReviewVerdict,
  type CommitRange,
  type OperatorLane,
  type RangeEvidence,
  type RangeRecord,
  type VerificationEvidence,
} from "./artifacts.js";
import {
  booleanOption,
  integerOption,
  listOption,
  option,
  parseArguments,
  rejectUnknownOptions,
  requiredOption,
  type ParsedArguments,
} from "./args.js";
import {
  resolveClaimState,
  resolveLiveClaims,
  claimComment,
  systemClock,
  type Clock,
  type LiveClaim,
} from "./claims.js";
import {
  commandBoard,
  commandConfigUser,
  commandDecide,
  commandHandoff,
  type BoardAccess,
  type OrchestratorGitHub,
} from "./orchestrator.js";
import { commandSweep } from "./sweep.js";
import {
  configToYaml,
  createDefaultConfig,
  loadConfig,
  parseConfigText,
  pipelineConfigJsonSchema,
  type PipelineConfig,
} from "./config.js";
import { GitAdapter } from "./git.js";
import {
  GitHubAdapter,
  type GitHubCheck,
  type GitHubComment,
  type GitHubIssue,
  type GitHubPullRequest,
} from "./github.js";
import {
  allowedTransitions,
  lifecycleStates,
  triageApplySources,
  triageApplyTargets,
  triageApproveSources,
  triageApproveTargets,
  routeState,
  stateFromLabels,
  statusLabel,
  type LifecycleState,
  type NextOperation,
  type OperationTarget,
} from "./lifecycle.js";
import { CLI_VERSION } from "./cli-info.js";
import {
  credentialExpirationReport,
  type CredentialExpiration,
} from "./credential-expiry.js";
import { matchesAny } from "./pattern.js";
import { bundledDocs, readBundledDoc, type BundledDoc } from "./bundled.js";
import { mergeProjectAgents, renderProjectAgents } from "./project-agents.js";
import {
  classifyProbe,
  readBranchRules,
  readProtection,
  readRulesets,
  summariseEnforcement,
  upToDateRequirement,
  type BranchRules,
  type BranchProtection,
  type EnforcementReport,
  type RulesetSummary,
} from "./enforcement.js";
import { absent, present, unreadable, type Reading } from "./reading.js";
import {
  hasRequiredReading,
  readingMatchesPolicy,
  readingMismatch,
  stageReading,
} from "./required-reading.js";
import { classifyTier, type TierDecision } from "./tier.js";
import { reviewRubric } from "./review-rubric.js";
import { loadPlan, validatePlan, type Plan } from "./plan.js";
import {
  resolveBuilderPolicy,
  resolveDefaultPolicy,
  resolvePullRequestBasePolicy,
  type TrustedPolicy,
} from "./policy.js";
import {
  failureFromUnknown,
  OutcomeError,
  success,
  type Outcome,
} from "./outcome.js";
import type { ProcessRunner } from "./process.js";
import { withRetryReporting } from "./transient-retry.js";
import { authorizeManagedDirtyResume } from "./managed-dirty-resume.js";
import { retireMergedLane, type LaneRetirement } from "./lane-retirement.js";
import {
  readRetryBudget,
  retryBudgetStop,
  retryLaneIssue,
  type RetryBudget,
} from "./retry-budget.js";
import { readLaneSpend, spendCapReached, type LaneSpend } from "./spend.js";
import { latestChecks, readBuildCiFindings } from "./ci-findings.js";
import {
  assertOperatorClosingIssue,
  assertOperatorLaneCurrent,
  operatorLaneForIssue,
  operatorLaneForPullRequest,
  readOperatorLane,
} from "./operator-lanes.js";

export interface CommandEnvironment {
  cwd: string;
  runner: ProcessRunner;
  clock?: Clock;
  environment?: Readonly<Record<string, string | undefined>>;
  signal?: AbortSignal;
  readCredentialExpirations?: () => Promise<CredentialExpiration[]>;
}

interface CommandContext extends CommandEnvironment {
  git: GitAdapter;
  clock: Clock;
}

interface ReviewClassification {
  tier: TierDecision;
  namespaces: string[];
  requiredNamespaces: string[];
  controlPlane: boolean;
  highRisk: boolean;
}

interface ReviewScope extends ReviewClassification {
  policy: TrustedPolicy;
  pr: GitHubPullRequest;
  files: string[];
}

interface VerifiedBuild {
  kind: "builder";
  issue: number;
  build: ReturnType<typeof BuildRecordSchema.parse>;
  evidence: VerificationEvidence;
  evidenceComment: GitHubComment;
}

type VerifiedPullRequest =
  VerifiedBuild | { kind: "operator"; issue: number; lane: OperatorLane };

interface RangeInput {
  issue: number;
  branch: string;
  baseSha: string;
  headSha: string;
}

interface RangeReviewScope extends ReviewClassification {
  policy: TrustedPolicy;
  issue: number;
  range: CommitRange;
  files: string[];
  commits: Array<{ sha: string; subject: string }>;
}

interface VerifiedRange {
  comments: GitHubComment[];
  record: RangeRecord;
  recordComment: GitHubComment;
  evidence: RangeEvidence;
  evidenceComment: GitHubComment;
}

const SAFE_COMMAND_ENV = ["PATH", "HOME", "LANG", "LC_ALL", "TMPDIR"] as const;

function context(environment: CommandEnvironment): CommandContext {
  return {
    ...environment,
    clock: environment.clock ?? systemClock,
    git: new GitAdapter(environment.runner, environment.cwd),
  };
}

function requiredSha(value: string, name = "sha"): string {
  if (!/^[0-9a-f]{40}$/.test(value)) {
    throw new OutcomeError(
      "INVALID_INPUT",
      `${name} must be a full lowercase commit SHA`,
    );
  }

  return value;
}

function workerIdentity(
  commandContext: CommandContext,
  policy: TrustedPolicy,
  role: "builder" | "reviewer" | "planner" | "plan-checker",
): { worker?: { runId: string; role: typeof role } } {
  if (policy.config.authentication?.mode !== "shared-login") return {};
  const environment = commandContext.environment ?? process.env;
  const runId = environment.AGENT_PIPELINE_WORKER_RUN_ID;
  if (
    environment.AGENT_PIPELINE_ROLE !== role ||
    runId === undefined ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      runId,
    )
  ) {
    throw new OutcomeError(
      "UNAUTHORIZED",
      "Shared-login evidence requires a fresh managed worker role and run identity",
    );
  }
  return { worker: { runId, role } };
}

function independentWorker(
  left: { worker?: { runId: string; role: string } | undefined },
  right: { worker?: { runId: string; role: string } | undefined },
  role: "reviewer" | "plan-checker",
): boolean {
  return (
    left.worker?.role === role &&
    right.worker?.role === (role === "reviewer" ? "builder" : "planner") &&
    left.worker.runId !== right.worker.runId
  );
}

function reviewParticipantActors(
  scope: ReviewScope,
  verified: VerifiedPullRequest,
  pushers: readonly string[],
): Set<string> {
  return new Set([
    scope.pr.author,
    ...(verified.kind === "operator"
      ? [verified.lane.actor]
      : [
          verified.build.claimant,
          verified.build.builder,
          verified.evidence.actor,
          verified.evidenceComment.author,
        ]),
    ...pushers,
  ]);
}

function independentPullRequestReviewer(
  scope: ReviewScope,
  verified: VerifiedPullRequest,
  reviewer: { worker?: { runId: string; role: string } | undefined },
  actor: string,
  participants: ReadonlySet<string>,
): boolean {
  if (verified.kind === "operator") {
    return (
      !participants.has(actor) &&
      (scope.policy.config.authentication?.mode !== "shared-login" ||
        reviewer.worker?.role === "reviewer")
    );
  }
  return scope.policy.config.authentication?.mode === "shared-login"
    ? independentWorker(reviewer, verified.build, "reviewer")
    : !participants.has(actor);
}

function requireRole(
  actor: string,
  actors: readonly string[],
  role: string,
): void {
  if (!actors.includes(actor)) {
    throw new OutcomeError(
      "UNAUTHORIZED",
      `${actor} is not configured for the ${role} role`,
    );
  }
}

function planned(message: string, data: Record<string, unknown>): Outcome {
  return success(`${message} planned`, {
    ...data,
    planned: true,
    completed: false,
  });
}

async function localConfig(
  commandContext: CommandContext,
  parsed: ParsedArguments,
) {
  return await loadConfig(
    commandContext.cwd,
    option(parsed, "config", ".agent-pipeline.yml"),
  );
}

async function github(commandContext: CommandContext): Promise<GitHubAdapter> {
  const repository = await commandContext.git.remoteRepository();
  if (repository === undefined) {
    throw new OutcomeError(
      "BLOCKED",
      "A GitHub origin remote is required for authoritative operations",
    );
  }

  return new GitHubAdapter(
    commandContext.runner,
    repository,
    commandContext.cwd,
  );
}

async function assertPolicyCurrent(
  githubAdapter: GitHubAdapter,
  policy: TrustedPolicy,
): Promise<void> {
  const liveSha = await githubAdapter.resolveCommitSha(policy.refName);
  if (liveSha !== policy.commitSha) {
    throw new OutcomeError("STALE", "Trusted policy branch moved", {
      expected: policy.commitSha,
      actual: liveSha,
    });
  }
}

async function reviewScope(
  githubAdapter: GitHubAdapter,
  prNumber: number,
): Promise<ReviewScope> {
  const pr = await githubAdapter.getPullRequest(prNumber);
  const policy = await resolvePullRequestBasePolicy(githubAdapter, pr);
  const files = await githubAdapter.listPullRequestFiles(
    prNumber,
    pr.baseSha,
    pr.headSha,
  );
  if (files.length === 0) {
    throw new OutcomeError("BLOCKED", "Pull request has no changed files");
  }
  return {
    policy,
    pr,
    files,
    ...classifyReview(
      policy.config,
      files,
      // Absent counts force the full tier rather than defaulting to zero, which
      // would read an unreadable diff as the smallest possible one.
      pr.additions === undefined || pr.deletions === undefined
        ? undefined
        : pr.additions + pr.deletions,
    ),
  };
}

/**
 * Namespace coverage, risk flags and tier for an immutable set of changed
 * files. Shared by the pull-request and range review shapes so both are judged
 * by one rule.
 */
function classifyReview(
  config: PipelineConfig,
  files: readonly string[],
  changedLines: number | undefined,
): ReviewClassification {
  const applicable = config.reviews.namespaces.filter((namespace) =>
    files.some((file) => matchesAny(namespace.paths, file)),
  );
  if (applicable.length === 0) {
    throw new OutcomeError(
      "BLOCKED",
      "No trusted review namespace covers the immutable diff",
    );
  }
  const controlPlane = files.some((file) =>
    matchesAny(config.controlPlanePaths, file),
  );
  const highRisk = files.some((file) => matchesAny(config.highRiskPaths, file));
  const namespaces = applicable.map((namespace) => namespace.name);
  const required = applicable
    .filter((namespace) => namespace.required)
    .map((namespace) => namespace.name);
  const uncovered = files.filter(
    (file) =>
      !applicable.some(
        (namespace) => namespace.required && matchesAny(namespace.paths, file),
      ),
  );
  if (required.length === 0 || uncovered.length > 0) {
    throw new OutcomeError(
      "BLOCKED",
      "Every changed path needs required independent review coverage",
      { uncovered },
    );
  }
  const tierConfig = config.trivialTier;
  const tier = classifyTier({
    enabled: tierConfig.enabled,
    namespace: tierConfig.namespace,
    applicable: namespaces,
    files,
    changedLines,
    maxFiles: tierConfig.maxFiles,
    maxLines: tierConfig.maxLines,
    controlPlane,
    highRisk,
    neverTrivial: tierConfig.neverTrivial,
  });
  return {
    tier,
    namespaces,
    // A trivial diff still needs a real verdict; it needs ONE instead of
    // several. The reduced set is always a subset of what the full tier would
    // have demanded, so this can never require something the full path did not.
    requiredNamespaces:
      tier.tier === "trivial" && tier.namespace !== undefined
        ? [tier.namespace]
        : required,
    controlPlane,
    highRisk,
  };
}

const RANGE_FLAGS = ["issue", "branch", "base", "head"] as const;

/**
 * Reads which review shape the caller asked for. A pull request and a commit
 * range never substitute for each other: mixing their flags, or naming
 * neither, is refused rather than resolved.
 */
function rangeInput(parsed: ParsedArguments): RangeInput | undefined {
  const pullRequest = parsed.options.has("pr");
  const present = RANGE_FLAGS.filter((flag) => parsed.options.has(flag));
  if (pullRequest && present.length > 0) {
    throw new OutcomeError(
      "INVALID_INPUT",
      "Review scopes to either --pr or a range (--issue, --branch, --base, --head), never both",
      { rangeFlags: present },
    );
  }
  if (pullRequest) return undefined;
  if (present.length !== RANGE_FLAGS.length) {
    throw new OutcomeError(
      "INVALID_INPUT",
      "Review requires --pr NUMBER or the full range --issue NUMBER --branch NAME --base SHA --head SHA",
      { missing: RANGE_FLAGS.filter((flag) => !present.includes(flag)) },
    );
  }
  return {
    issue: integerOption(parsed, "issue"),
    branch: requiredOption(parsed, "branch"),
    baseSha: requiredSha(requiredOption(parsed, "base"), "base"),
    headSha: requiredSha(requiredOption(parsed, "head"), "head"),
  };
}

// A range is reviewed under the live trusted default-branch policy. Range
// artifacts bind code by content, so they bind policy by content too: they are
// accepted when their configDigest matches, and policySha is provenance.
async function rangeReviewScope(
  commandContext: CommandContext,
  githubAdapter: GitHubAdapter,
  input: RangeInput,
): Promise<RangeReviewScope> {
  const policy = await resolveDefaultPolicy(githubAdapter);
  const inspected = await commandContext.git.inspectRange(
    input.branch,
    input.baseSha,
    input.headSha,
  );
  if (inspected.files.length === 0) {
    throw new OutcomeError("BLOCKED", "Range has no changed files");
  }
  return {
    policy,
    issue: input.issue,
    range: {
      branch: input.branch,
      baseSha: input.baseSha,
      headSha: input.headSha,
      contentDigest: inspected.contentDigest,
    },
    files: inspected.files,
    commits: inspected.commits,
    ...classifyReview(policy.config, inspected.files, inspected.changedLines),
  };
}

export function requiredCommands(
  config: PipelineConfig,
  files: readonly string[],
): Array<{ name: string; argv: string[]; timeoutSeconds: number }> {
  return Object.entries(config.commands)
    .filter(([, command]) => command.required && command.when !== "manual")
    .filter(
      ([, command]) =>
        command.when === "always" ||
        files.some((file) => matchesAny(command.paths, file)),
    )
    .map(([name, command]) => ({
      name,
      argv: [...command.run],
      timeoutSeconds: command.timeoutSeconds,
    }));
}

export function parseEvidence(value: unknown): VerificationEvidence {
  const parsed = VerificationEvidenceSchema.safeParse(value);
  if (!parsed.success) {
    throw new OutcomeError("MALFORMED", "Verification evidence is invalid", {
      issues: parsed.error.issues,
    });
  }
  const { digest: recordedDigest, ...unsigned } = parsed.data;
  if (evidenceDigest(unsigned) !== recordedDigest) {
    throw new OutcomeError(
      "MALFORMED",
      "Verification evidence digest is invalid",
    );
  }
  assertUniqueCommandNames(parsed.data.commands);
  return parsed.data;
}

function assertUniqueCommandNames(
  commands: readonly VerificationEvidence["commands"][number][],
): void {
  const names = commands.map((command) => command.name);
  if (new Set(names).size !== names.length) {
    throw new OutcomeError(
      "MALFORMED",
      "Verification evidence contains duplicate command names",
    );
  }
}

export function parseRangeEvidence(value: unknown): RangeEvidence {
  const parsed = RangeEvidenceSchema.safeParse(value);
  if (!parsed.success) {
    throw new OutcomeError("MALFORMED", "Range evidence is invalid", {
      issues: parsed.error.issues,
    });
  }
  const { digest: recordedDigest, ...unsigned } = parsed.data;
  if (rangeEvidenceDigest(unsigned) !== recordedDigest) {
    throw new OutcomeError("MALFORMED", "Range evidence digest is invalid");
  }
  assertUniqueCommandNames(parsed.data.commands);
  return parsed.data;
}

export function verifyEvidencePolicy(
  evidence: VerificationEvidence,
  policy: TrustedPolicy,
  sha: string,
  issue: number,
  files: readonly string[],
): void {
  if (
    evidence.sha !== sha ||
    evidence.issue !== issue ||
    evidence.policySha !== policy.commitSha ||
    evidence.configDigest !== policy.configDigest
  ) {
    throw new OutcomeError(
      "STALE",
      "Verification evidence is not bound to the trusted policy, issue, and head",
    );
  }
  requireRole(evidence.actor, policy.config.roles.builders, "builder");
  assertRequiredCommandsRan(evidence.commands, policy.config, files);
}

function assertRequiredCommandsRan(
  commands: readonly VerificationEvidence["commands"][number][],
  config: PipelineConfig,
  files: readonly string[],
): void {
  const expected = requiredCommands(config, files);
  if (commands.length !== expected.length) {
    throw new OutcomeError(
      "BLOCKED",
      "Verification evidence has missing or extra commands",
      {
        expected: expected.map((command) => command.name),
        actual: commands.map((command) => command.name),
      },
    );
  }
  for (let index = 0; index < expected.length; index += 1) {
    const actual = commands[index]!;
    const required = expected[index]!;
    if (
      actual.name !== required.name ||
      stableJson(actual.argv) !== stableJson(required.argv) ||
      actual.exitCode !== 0
    ) {
      throw new OutcomeError(
        "BLOCKED",
        `Verification command does not match trusted policy: ${required.name}`,
      );
    }
  }
}

export function verifyRangeEvidencePolicy(
  evidence: RangeEvidence,
  policy: TrustedPolicy,
  issue: number,
  range: Pick<CommitRange, "branch" | "contentDigest">,
  files: readonly string[],
): void {
  if (
    evidence.issue !== issue ||
    evidence.range.branch !== range.branch ||
    evidence.range.contentDigest !== range.contentDigest ||
    evidence.configDigest !== policy.configDigest
  ) {
    throw new OutcomeError(
      "STALE",
      "Range evidence is not bound to the trusted policy content, issue, and range content",
    );
  }
  requireRole(evidence.actor, policy.config.roles.builders, "builder");
  assertRequiredCommandsRan(evidence.commands, policy.config, files);
}

function trustedArtifacts<K extends Parameters<typeof decodeArtifact>[1]>(
  comments: readonly GitHubComment[],
  kind: K,
  trustedActors: readonly string[],
): Array<{
  comment: GitHubComment;
  artifact: NonNullable<ReturnType<typeof decodeArtifact<K>>>;
}> {
  const trusted = new Set(trustedActors);
  const results: Array<{
    comment: GitHubComment;
    artifact: NonNullable<ReturnType<typeof decodeArtifact<K>>>;
  }> = [];
  for (const comment of comments) {
    if (!comment.body.includes(`<!-- agent-pipeline:${kind}:v1\n`)) continue;
    if (!trusted.has(comment.author)) continue;
    const artifact = decodeArtifact(comment.body, kind);
    if (artifact !== undefined) {
      results.push({
        comment,
        artifact,
      });
    }
  }
  return results;
}

function latestReviewVerdicts(
  comments: readonly GitHubComment[],
  policy: TrustedPolicy,
  sha: string,
) {
  const verdicts = trustedArtifacts(
    comments,
    "review-verdict",
    policy.config.roles.reviewers,
  ).filter(
    ({ artifact, comment }) =>
      artifact.actor === comment.author &&
      artifact.sha === sha &&
      artifact.policySha === policy.commitSha &&
      artifact.configDigest === policy.configDigest,
  );
  return latestByNamespace(verdicts);
}

function latestByNamespace<
  T extends { comment: GitHubComment; artifact: { namespace: string } },
>(verdicts: readonly T[]): Map<string, T> {
  const latest = new Map<string, T>();
  for (const verdict of verdicts) {
    const previous = latest.get(verdict.artifact.namespace);
    if (
      previous === undefined ||
      verdict.comment.createdAt.localeCompare(previous.comment.createdAt) > 0 ||
      (verdict.comment.createdAt === previous.comment.createdAt &&
        verdict.comment.id > previous.comment.id)
    ) {
      latest.set(verdict.artifact.namespace, verdict);
    }
  }
  return latest;
}

function matchesRangeContent(
  artifact: { issue: number; range: CommitRange; configDigest: string },
  scope: Pick<RangeReviewScope, "issue" | "range" | "policy">,
): boolean {
  return (
    artifact.issue === scope.issue &&
    artifact.range.branch === scope.range.branch &&
    artifact.range.contentDigest === scope.range.contentDigest &&
    artifact.configDigest === scope.policy.configDigest
  );
}

// A verdict binds the content it judged, so one recorded for another base and
// head with the same content digest is current: that is a rebase that kept the
// content.
function latestRangeVerdicts(
  comments: readonly GitHubComment[],
  scope: RangeReviewScope,
) {
  return latestByNamespace(
    trustedArtifacts(
      comments,
      "range-verdict",
      scope.policy.config.roles.reviewers,
    ).filter(
      ({ artifact, comment }) =>
        artifact.actor === comment.author &&
        matchesRangeContent(artifact, scope),
    ),
  );
}

async function postCommentRecover(
  githubAdapter: GitHubAdapter,
  number: number,
  body: string,
  actor: string,
): Promise<GitHubComment> {
  for (const kind of [
    "review-verdict",
    "range-verdict",
    "epic-plan",
    "plan-verdict",
  ] as const) {
    const artifact = decodeArtifact(body, kind);
    if (artifact?.worker === undefined) continue;
    const existing = (await githubAdapter.listIssueComments(number)).filter(
      (comment) => {
        if (comment.author !== actor) return false;
        const previous = decodeArtifact(comment.body, kind);
        return (
          previous !== undefined &&
          previous.worker?.runId === artifact.worker?.runId &&
          previous?.worker?.role === artifact.worker?.role &&
          (!("namespace" in artifact) ||
            ("namespace" in previous &&
              previous.namespace === artifact.namespace))
        );
      },
    );
    if (existing.length > 1) {
      throw new OutcomeError(
        "CONFLICT",
        "Multiple artifacts exist for the same worker run",
      );
    }
    if (existing[0] !== undefined) {
      if (existing[0].body === body) return existing[0];
      const previous = decodeArtifact(existing[0].body, kind);
      if (
        (kind === "review-verdict" || kind === "range-verdict") &&
        previous !== undefined &&
        "verdict" in previous &&
        "verdict" in artifact &&
        previous.verdict !== artifact.verdict
      ) {
        throw new OutcomeError(
          "CONFLICT",
          "A review decision cannot be overwritten; use a fresh review stage",
        );
      }
      return await githubAdapter.updateComment(existing[0].id, body, actor);
    }
  }
  try {
    return await githubAdapter.postComment(number, body);
  } catch (error) {
    if (!(error instanceof OutcomeError) || error.outcome.code !== "UNKNOWN") {
      throw error;
    }
    const matching = (await githubAdapter.listIssueComments(number)).filter(
      (comment) => comment.author === actor && comment.body === body,
    );
    if (matching.length === 1) return matching[0]!;
    throw error;
  }
}

async function verifiedBuild(
  githubAdapter: GitHubAdapter,
  scope: ReviewScope,
  comments: readonly GitHubComment[],
): Promise<VerifiedBuild> {
  const buildRecords = trustedArtifacts(
    comments,
    "build-record",
    scope.policy.config.roles.builders,
  ).filter(
    ({ artifact, comment }) =>
      artifact.builder === comment.author &&
      artifact.builder === scope.pr.author &&
      artifact.sha === scope.pr.headSha &&
      artifact.policySha === scope.policy.commitSha &&
      artifact.configDigest === scope.policy.configDigest,
  );
  if (buildRecords.length !== 1) {
    throw new OutcomeError(
      "BLOCKED",
      "Exactly one current trusted build identity is required",
      { count: buildRecords.length },
    );
  }
  const build = buildRecords[0]!.artifact;
  if (
    scope.policy.config.authentication?.mode === "shared-login" &&
    build.worker?.role !== "builder"
  ) {
    throw new OutcomeError(
      "BLOCKED",
      "Shared-login build identity requires builder run attribution",
    );
  }
  requireRole(build.builder, scope.policy.config.roles.builders, "builder");
  requireRole(build.claimant, scope.policy.config.roles.builders, "builder");
  const issueComments = await githubAdapter.listIssueComments(build.issue);
  const historicalClaims = trustedArtifacts(
    issueComments,
    "claim",
    scope.policy.config.roles.builders,
  ).filter(
    ({ artifact, comment }) =>
      artifact.action === "acquire" &&
      artifact.actor === comment.author &&
      artifact.actor === build.claimant &&
      artifact.issue === build.issue &&
      artifact.laneNonce === build.laneNonce &&
      artifact.tokenNonce === build.claimTokenNonce &&
      artifact.configDigest === scope.policy.configDigest,
  );
  if (historicalClaims.length === 0) {
    throw new OutcomeError(
      "BLOCKED",
      "Build identity lacks a trusted historical claim",
    );
  }
  resolveClaimState(
    issueComments,
    build.issue,
    scope.policy.config,
    scope.policy.commitSha,
    scope.policy.configDigest,
    new Date(),
  );
  const current = trustedArtifacts(
    comments,
    "verification",
    scope.policy.config.roles.builders,
  ).filter(({ comment, artifact }) => {
    const evidence = artifact;
    return (
      evidence.sha === scope.pr.headSha &&
      evidence.policySha === scope.policy.commitSha &&
      evidence.configDigest === scope.policy.configDigest &&
      evidence.actor === comment.author &&
      (scope.policy.config.authentication?.mode !== "shared-login" ||
        (evidence.worker?.role === "builder" &&
          evidence.worker.runId === build.worker?.runId)) &&
      evidence.actor === build.builder
    );
  });
  if (current.length !== 1) {
    throw new OutcomeError(
      "BLOCKED",
      "Exactly one current trusted verification artifact is required",
      { count: current.length },
    );
  }
  const evidence = parseEvidence(current[0]!.artifact);
  verifyEvidencePolicy(
    evidence,
    scope.policy,
    scope.pr.headSha,
    build.issue,
    scope.files,
  );
  if (evidence.digest !== build.evidenceDigest) {
    throw new OutcomeError(
      "STALE",
      "Build identity references a different evidence digest",
    );
  }
  return {
    kind: "builder",
    issue: build.issue,
    build,
    evidence,
    evidenceComment: current[0]!.comment,
  };
}

async function verifiedPullRequest(
  adapter: GitHubAdapter,
  scope: ReviewScope,
): Promise<VerifiedPullRequest> {
  const comments = await adapter.listIssueComments(scope.pr.number);
  const lane = await readOperatorLane(
    adapter,
    scope.pr,
    scope.policy.config,
    comments,
  );
  if (lane === undefined) return await verifiedBuild(adapter, scope, comments);
  assertOperatorLaneCurrent(lane, scope.pr, scope.policy);
  await adapter.assertPullRequestClosesIssue(scope.pr.number, lane.issue);
  return { kind: "operator", issue: lane.issue, lane };
}

async function verifiedRange(
  githubAdapter: GitHubAdapter,
  scope: RangeReviewScope,
): Promise<VerifiedRange> {
  const { config, configDigest } = scope.policy;
  const comments = await githubAdapter.listIssueComments(scope.issue);
  const records = trustedArtifacts(
    comments,
    "range-record",
    config.roles.builders,
  ).filter(
    ({ artifact, comment }) =>
      artifact.builder === comment.author &&
      matchesRangeContent(artifact, scope),
  );
  if (records.length !== 1) {
    throw new OutcomeError(
      "BLOCKED",
      "Exactly one current trusted range record is required",
      { count: records.length, contentDigest: scope.range.contentDigest },
    );
  }
  const record = records[0]!.artifact;
  const sharedLogin = config.authentication?.mode === "shared-login";
  if (sharedLogin && record.worker?.role !== "builder") {
    throw new OutcomeError(
      "BLOCKED",
      "Shared-login range record requires builder run attribution",
    );
  }
  requireRole(record.builder, config.roles.builders, "builder");
  requireRole(record.claimant, config.roles.builders, "builder");
  const historicalClaims = trustedArtifacts(
    comments,
    "claim",
    config.roles.builders,
  ).filter(
    ({ artifact, comment }) =>
      artifact.action === "acquire" &&
      artifact.actor === comment.author &&
      artifact.actor === record.claimant &&
      artifact.issue === record.issue &&
      artifact.laneNonce === record.laneNonce &&
      artifact.tokenNonce === record.claimTokenNonce &&
      artifact.configDigest === configDigest,
  );
  if (historicalClaims.length === 0) {
    throw new OutcomeError(
      "BLOCKED",
      "Range record lacks a trusted historical claim",
    );
  }
  resolveClaimState(
    comments,
    scope.issue,
    config,
    scope.policy.commitSha,
    configDigest,
    new Date(),
  );
  const current = trustedArtifacts(
    comments,
    "range-evidence",
    config.roles.builders,
  ).filter(
    ({ artifact, comment }) =>
      matchesRangeContent(artifact, scope) &&
      artifact.actor === comment.author &&
      artifact.actor === record.builder &&
      (!sharedLogin ||
        (artifact.worker?.role === "builder" &&
          artifact.worker.runId === record.worker?.runId)),
  );
  if (current.length !== 1) {
    throw new OutcomeError(
      "BLOCKED",
      "Exactly one current trusted range evidence artifact is required",
      { count: current.length, contentDigest: scope.range.contentDigest },
    );
  }
  const evidence = parseRangeEvidence(current[0]!.artifact);
  verifyRangeEvidencePolicy(
    evidence,
    scope.policy,
    scope.issue,
    scope.range,
    scope.files,
  );
  if (evidence.digest !== record.evidenceDigest) {
    throw new OutcomeError(
      "STALE",
      "Range record references a different evidence digest",
    );
  }
  return {
    comments,
    record,
    recordComment: records[0]!.comment,
    evidence,
    evidenceComment: current[0]!.comment,
  };
}

function rangeParticipantActors(verified: VerifiedRange): Set<string> {
  return new Set([
    verified.record.claimant,
    verified.record.builder,
    verified.recordComment.author,
    verified.evidence.actor,
    verified.evidenceComment.author,
  ]);
}

// The actor that produced a range never judges it. Strict mode compares GitHub
// actors; shared-login compares managed worker runs, exactly like a PR.
function independentRangeReviewer(
  policy: TrustedPolicy,
  verified: VerifiedRange,
  reviewer: {
    actor: string;
    worker?: { runId: string; role: string } | undefined;
  },
): boolean {
  return policy.config.authentication?.mode === "shared-login"
    ? independentWorker(reviewer, verified.record, "reviewer")
    : !rangeParticipantActors(verified).has(reviewer.actor);
}

async function inspectRepository(
  commandContext: CommandContext,
): Promise<Record<string, unknown>> {
  const root = await commandContext.git.root();
  const entries = new Set(await readdir(root));
  return {
    root,
    projectName: path.basename(root),
    repository: await commandContext.git.remoteRepository(),
    currentBranch: await commandContext.git.branch(),
    clean: await commandContext.git.isClean(),
    detected: {
      node: entries.has("package.json"),
      python: entries.has("pyproject.toml"),
      make: entries.has("Makefile"),
      just: entries.has("justfile"),
    },
  };
}

async function commandInit(
  commandContext: CommandContext,
  parsed: ParsedArguments,
): Promise<Outcome> {
  rejectUnknownOptions(parsed, ["output", "force", "dry-run"]);
  const inspection = await inspectRepository(commandContext);
  const output = path.resolve(
    commandContext.cwd,
    option(parsed, "output", ".agent-pipeline.yml")!,
  );
  const config = createDefaultConfig(
    inspection.projectName as string,
    inspection.repository as string | undefined,
  );
  const readFirst = await onboardingReading(commandContext.cwd);
  if (readFirst.length > 0) config.readFirst = readFirst;
  let outputExists = false;
  try {
    await access(output);
    outputExists = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      outputExists = false;
    } else {
      throw new OutcomeError("BLOCKED", "Unable to inspect output path");
    }
  }
  if (outputExists && !booleanOption(parsed, "force")) {
    throw new OutcomeError(
      "CONFLICT",
      `Refusing to overwrite existing file: ${output}`,
    );
  }
  // A repository's own agent instructions are not ours to replace, so an
  // existing AGENTS.md is appended to and only a section this tool wrote before
  // is rewritten.
  const agentsPath = path.resolve(commandContext.cwd, "AGENTS.md");
  const section = renderProjectAgents(config);
  let agentsText = section;
  let agentsAction: "created" | "appended" | "replaced" = "created";
  try {
    const existing = await readFile(agentsPath, "utf8");
    const merged = mergeProjectAgents(existing, section);
    agentsText = merged.text;
    agentsAction = merged.action;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new OutcomeError("BLOCKED", "Unable to inspect AGENTS.md", {
        path: agentsPath,
      });
    }
  }

  if (booleanOption(parsed, "dry-run")) {
    return planned("Repository initialization", {
      output,
      inspection,
      config,
      agents: { path: agentsPath, action: agentsAction, text: agentsText },
    });
  }
  await writeFile(output, configToYaml(config), {
    encoding: "utf8",
    mode: 0o600,
  });
  await writeFile(agentsPath, agentsText, { encoding: "utf8" });
  return success("Repository initialized", {
    output,
    inspection,
    config,
    agents: { path: agentsPath, action: agentsAction },
  });
}

async function commandOnboard(
  commandContext: CommandContext,
  parsed: ParsedArguments,
): Promise<Outcome> {
  rejectUnknownOptions(parsed, []);
  const inspection = await inspectRepository(commandContext);
  const proposedConfig = createDefaultConfig(
    inspection.projectName as string,
    inspection.repository as string | undefined,
  );
  const configPath = path.resolve(commandContext.cwd, ".agent-pipeline.yml");
  let configText: string | undefined;
  try {
    configText = await readFile(configPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (configText !== undefined) {
    // Inspect nodes without validating alias-free adapters, which historically
    // receive a default proposal even when their existing config is invalid.
    const document = YAML.parseDocument(configText, {
      strict: true,
      uniqueKeys: true,
    });
    const configuredLifecycle = YAML.isMap(document.contents)
      ? document.contents.get("lifecycle", true)
      : undefined;
    const lifecycle = YAML.isAlias(configuredLifecycle)
      ? configuredLifecycle.resolve(document)
      : configuredLifecycle;
    if (YAML.isMap(lifecycle) && lifecycle.has("statusAliases")) {
      const configuredAliases = lifecycle.get("statusAliases", true);
      const aliases = YAML.isAlias(configuredAliases)
        ? configuredAliases.resolve(document)
        : configuredAliases;
      if (!YAML.isMap(aliases) || aliases.items.length > 0)
        proposedConfig.lifecycle = parseConfigText(
          configText,
          configPath,
        ).lifecycle;
    }
  }
  const readFirst = await onboardingReading(commandContext.cwd);
  if (readFirst.length > 0) proposedConfig.readFirst = readFirst;
  const statusLabels = await aliasedStatusLabels(
    commandContext,
    proposedConfig,
  );
  return success("Repository inspected for onboarding", {
    inspection,
    proposedConfig,
    ...(statusLabels === undefined ? {} : { statusLabels }),
    // Proposed for the SAME human approval as the adapter. It points at the
    // pipeline's contract rather than copying it, so the rules cannot drift
    // per project.
    proposedAgents: {
      path: path.resolve(commandContext.cwd, "AGENTS.md"),
      text: renderProjectAgents(proposedConfig),
    },
  });
}

async function aliasedStatusLabels(
  commandContext: CommandContext,
  config: PipelineConfig,
): Promise<{ present: string[]; missing: string[] } | undefined> {
  const aliases = config.lifecycle?.statusAliases;
  if (aliases === undefined || Object.keys(aliases).length === 0)
    return undefined;
  const adapter = await github(commandContext);
  const existing = new Set(await adapter.listRepositoryLabels());
  const expected = lifecycleStates.map((state) => statusLabel(state, aliases));
  return {
    present: expected.filter((label) => existing.has(label)),
    missing: expected.filter((label) => !existing.has(label)),
  };
}

async function onboardingReading(cwd: string): Promise<string[]> {
  const files: string[] = [];
  for (const file of ["AGENTS.md", ".github/copilot-instructions.md"]) {
    try {
      const info = await lstat(path.resolve(cwd, file));
      if (!info.isFile())
        throw new OutcomeError(
          "BLOCKED",
          `Onboarding reading must be a regular file: ${file}`,
        );
      files.push(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return files;
}

async function commandDocs(
  parsed: ParsedArguments,
  requested: string | undefined,
): Promise<Outcome> {
  rejectUnknownOptions(parsed, []);
  if (requested === undefined || !(requested in bundledDocs)) {
    throw new OutcomeError(
      "INVALID_INPUT",
      `Unknown document; expected one of: ${Object.keys(bundledDocs).join(", ")}`,
    );
  }
  const doc = await readBundledDoc(requested as BundledDoc);
  return success(`Bundled document: ${requested}`, {
    document: requested,
    path: doc.path,
    text: doc.text,
  });
}

async function commandConfigValidate(
  commandContext: CommandContext,
  parsed: ParsedArguments,
): Promise<Outcome> {
  rejectUnknownOptions(parsed, ["config", "schema"]);
  if (booleanOption(parsed, "schema")) {
    return success("Configuration JSON Schema", pipelineConfigJsonSchema);
  }
  const loaded = await localConfig(commandContext, parsed);
  return success("Configuration is valid", {
    path: loaded.path,
    schemaVersion: loaded.config.schemaVersion,
    pipelineVersion: loaded.config.pipelineVersion,
  });
}

/**
 * Probes what the PLATFORM enforces, as opposed to what the pipeline enforces.
 * Every field is three-state, because "GitHub says this repository's plan has
 * no branch protection" and "I could not read branch protection" are opposite
 * findings and only one of them means the branch is unguarded.
 *
 * Owed by ADR 0007's amendment: until this existed the documentation had to
 * tell the operator to go and check the settings by hand.
 */
async function enforcementReport(
  githubAdapter: GitHubAdapter,
  defaultBranch: string,
): Promise<EnforcementReport> {
  let branchProtection: Reading<BranchProtection>;
  try {
    branchProtection = readProtection(
      await githubAdapter.branchProtectionRaw(defaultBranch),
    );
  } catch (error) {
    branchProtection = classifyProbe(
      error,
      "branch protection",
      `no branch protection is configured on ${defaultBranch}`,
    );
  }

  let rulesets: Reading<RulesetSummary>;
  try {
    rulesets = readRulesets(await githubAdapter.rulesetsRaw());
  } catch (error) {
    rulesets = classifyProbe(error, "rulesets", "no ruleset is configured");
  }

  let codeownersFile: Reading<{ path: string }>;
  try {
    await githubAdapter.getFileAtRef(".github/CODEOWNERS", defaultBranch);
    codeownersFile = present({ path: ".github/CODEOWNERS" });
  } catch (error) {
    codeownersFile = classifyProbe(
      error,
      "CODEOWNERS",
      "no .github/CODEOWNERS on the default branch",
    );
  }

  // Enforcement is a fact about protection, not about the file. A CODEOWNERS
  // that nothing requires is a list of names, so an unreadable protection makes
  // this unreadable too rather than false.
  const codeownersEnforced: Reading<boolean> =
    branchProtection.state === "unreadable"
      ? unreadable("branch protection is unreadable, so enforcement is unknown")
      : codeownersFile.state !== "present"
        ? absent("there is no CODEOWNERS to enforce")
        : branchProtection.state === "absent"
          ? absent("no branch protection requires a code owner's review")
          : present(branchProtection.value.requiresCodeOwnerReview);

  const branchRules = await effectiveBranchRules(githubAdapter, defaultBranch);
  const mergeQueue: Reading<boolean> =
    branchRules.state === "present"
      ? branchRules.value.mergeQueue
        ? present(true)
        : absent("no active merge queue rule applies to this branch")
      : branchRules;

  const partial = {
    repository: githubAdapter.repository,
    defaultBranch,
    branchProtection,
    rulesets,
    codeownersFile,
    codeownersEnforced,
    mergeQueue,
    upToDateBranch: upToDateRequirement(branchProtection, branchRules),
  };
  return { ...partial, summary: summariseEnforcement(partial) };
}

async function effectiveBranchRules(
  githubAdapter: GitHubAdapter,
  branch: string,
): Promise<Reading<BranchRules>> {
  try {
    return readBranchRules(await githubAdapter.branchRulesRaw(branch));
  } catch (error) {
    return classifyProbe(
      error,
      "effective branch rules",
      "no active branch rules are configured",
    );
  }
}

async function requireCurrentBase(
  githubAdapter: GitHubAdapter,
  pr: GitHubPullRequest,
): Promise<{ baseSha: string; viaMergeQueue: boolean }> {
  const baseSha = await githubAdapter.resolveCommitSha(pr.baseRef);
  if (await githubAdapter.isCommitAncestor(baseSha, pr.headSha)) {
    return { baseSha, viaMergeQueue: false };
  }
  const rules = await effectiveBranchRules(githubAdapter, pr.baseRef);
  if (
    rules.state === "present" &&
    rules.value.mergeQueue &&
    rules.value.requiredChecks.length > 0
  ) {
    return { baseSha, viaMergeQueue: true };
  }
  throw new OutcomeError(
    "STALE",
    "Pull request head does not contain the current base. Run a builder build sync stage, then CI and independent review on the new head before shipping",
    {
      pr: pr.number,
      sha: pr.headSha,
      base: pr.baseRef,
      baseSha,
      branchRules: rules,
    },
  );
}

async function commandDoctor(
  commandContext: CommandContext,
  parsed: ParsedArguments,
): Promise<Outcome> {
  rejectUnknownOptions(parsed, ["config", "allow-dirty"]);
  const loaded = await localConfig(commandContext, parsed);
  const credentials = credentialExpirationReport(
    (await commandContext.readCredentialExpirations?.()) ?? [],
    commandContext.clock.now(),
  );
  if (credentials.expired) {
    throw new OutcomeError(
      "UNAUTHORIZED",
      "A configured GitHub role credential has expired",
      credentials,
    );
  }
  const githubAdapter = await github(commandContext);
  try {
    await githubAdapter.authStatus();
  } catch (error) {
    if (!(error instanceof OutcomeError)) throw error;
    const authentication: unknown = error.outcome.data;
    throw new OutcomeError(
      error.outcome.code,
      error.message,
      { ...credentials, authentication },
      error.outcome.retryable,
    );
  }
  const policy = await resolveDefaultPolicy(githubAdapter);
  const clean = await commandContext.git.isClean();
  if (!clean && !booleanOption(parsed, "allow-dirty")) {
    throw new OutcomeError("DIRTY", "Repository is dirty");
  }
  if (configToYaml(loaded.config) !== configToYaml(policy.config)) {
    throw new OutcomeError(
      "STALE",
      "Local configuration does not exactly match trusted remote policy",
      {
        trustedPolicySha: policy.commitSha,
        trustedConfigDigest: policy.configDigest,
      },
    );
  }
  const enforcement = await enforcementReport(githubAdapter, policy.refName);
  const statusLabels = await aliasedStatusLabels(commandContext, policy.config);
  return success(
    credentials.warnings.length === 0
      ? "Repository doctor checks passed"
      : "Repository doctor checks passed with credential warnings",
    {
      root: await commandContext.git.root(),
      clean,
      repository: githubAdapter.repository,
      trustedPolicySha: policy.commitSha,
      trustedConfigDigest: policy.configDigest,
      // What the PLATFORM enforces, separate from what the pipeline enforces.
      // A pipeline gate holding is not evidence that a branch is guarded.
      enforcement,
      ...(statusLabels === undefined ? {} : { statusLabels }),
      ...credentials,
    },
  );
}

async function commandReport(
  commandContext: CommandContext,
  parsed: ParsedArguments,
): Promise<Outcome> {
  rejectUnknownOptions(parsed, ["title", "body", "body-file", "dry-run"]);
  const title = requiredOption(parsed, "title");
  const bodyFile = option(parsed, "body-file");
  const body =
    bodyFile === undefined
      ? requiredOption(parsed, "body")
      : await readFile(path.resolve(commandContext.cwd, bodyFile), "utf8");
  if (title.length > 256 || body.length > 60_000) {
    throw new OutcomeError("INVALID_INPUT", "Issue content exceeds limits");
  }
  const githubAdapter = await github(commandContext);
  const policy = await resolveDefaultPolicy(githubAdapter);
  const request = {
    title,
    body: `## Report\n\n${body}\n\n_Reported through agent-pipeline v${CLI_VERSION}._`,
    labels: [
      statusLabel("needs-triage", policy.config.lifecycle?.statusAliases),
    ],
  };
  await assertPolicyCurrent(githubAdapter, policy);
  if (booleanOption(parsed, "dry-run")) {
    return planned("Issue creation", { request });
  }
  return success("Issue reported", {
    issue: await githubAdapter.createIssue(request),
  });
}

async function commandTriageInspect(
  commandContext: CommandContext,
  parsed: ParsedArguments,
): Promise<Outcome> {
  rejectUnknownOptions(parsed, ["issue"]);
  const issueNumber = integerOption(parsed, "issue");
  const githubAdapter = await github(commandContext);
  const [policy, issue] = await Promise.all([
    resolveDefaultPolicy(githubAdapter),
    githubAdapter.getIssue(issueNumber),
  ]);
  return success("Issue loaded for triage", {
    issue: {
      number: issue.number,
      title: issue.title,
      author: issue.author,
      labels: issue.labels,
      untrustedBody: issue.body,
    },
    currentState: stateFromLabels(
      issue.labels,
      policy.config.lifecycle?.statusAliases,
    ),
    policySha: policy.commitSha,
  });
}

async function commandTriageApply(
  commandContext: CommandContext,
  parsed: ParsedArguments,
  humanApproval = false,
): Promise<Outcome> {
  rejectUnknownOptions(parsed, ["issue", "state", "dry-run"]);
  const issueNumber = integerOption(parsed, "issue");
  const next = requiredOption(parsed, "state") as LifecycleState;
  const sources: readonly string[] = humanApproval
    ? triageApproveSources
    : triageApplySources;
  const targets: readonly string[] = humanApproval
    ? triageApproveTargets
    : triageApplyTargets;
  if (!(lifecycleStates as readonly string[]).includes(next)) {
    throw new OutcomeError(
      "INVALID_INPUT",
      `Unknown lifecycle state: ${next}`,
      { state: next, allowedStates: targets, fromStates: sources },
    );
  }
  const githubAdapter = await github(commandContext);
  const [policy, actor, issue] = await Promise.all([
    resolveDefaultPolicy(githubAdapter),
    githubAdapter.currentActor(),
    githubAdapter.getIssue(issueNumber),
  ]);
  requireRole(
    actor,
    humanApproval
      ? policy.config.github.humanApprovers
      : policy.config.roles.triagers,
    humanApproval ? "human approver" : "triager",
  );
  const current = stateFromLabels(
    issue.labels,
    policy.config.lifecycle?.statusAliases,
  );
  if (!sources.includes(current) || !targets.includes(next)) {
    throw new OutcomeError(
      "UNAUTHORIZED",
      "Triage cannot assert another stage's completion",
      { current, state: next, allowedStates: targets, fromStates: sources },
    );
  }
  if (!allowedTransitions(current).includes(next)) {
    throw new OutcomeError(
      "BLOCKED",
      `Lifecycle transition is not allowed: ${current} -> ${next}`,
    );
  }
  await assertPolicyCurrent(githubAdapter, policy);
  if (booleanOption(parsed, "dry-run")) {
    return planned("Triage transition", {
      issue: issueNumber,
      from: current,
      to: next,
      actor,
    });
  }
  const readBack = await githubAdapter.transitionStatusLabel(
    issueNumber,
    issue.labels,
    statusLabel(next, policy.config.lifecycle?.statusAliases),
  );
  return success("Triage transition completed", {
    issue: issueNumber,
    from: current,
    to: next,
    labels: readBack.labels,
  });
}

function inactiveIssueReason(
  issue: Pick<GitHubIssue, "state" | "labels">,
  config: PipelineConfig,
): string | undefined {
  if (issue.state.toLowerCase() !== "open") return "issue is closed";
  const state = stateFromLabels(issue.labels, config.lifecycle?.statusAliases);
  if (state === "parked" || state === "ready-for-human")
    return "waiting on a human";
  return undefined;
}

async function requireActiveIssue(
  adapter: GitHubAdapter,
  issue: number,
  config: PipelineConfig,
): Promise<void> {
  const reason = inactiveIssueReason(await adapter.getIssue(issue), config);
  if (reason !== undefined)
    throw new OutcomeError("BLOCKED", reason, { issue });
}

async function recordIssueState(
  adapter: GitHubAdapter,
  issueNumber: number,
  next: LifecycleState,
  config: PipelineConfig,
): Promise<void> {
  const issue = await adapter.getIssue(issueNumber);
  const current = stateFromLabels(
    issue.labels,
    config.lifecycle?.statusAliases,
  );
  if (current === next) return;
  if (current === "parked" || current === "ready-for-human") {
    throw new OutcomeError(
      "BLOCKED",
      "Operator-owned issue cannot advance automatically",
    );
  }
  await adapter.transitionStatusLabel(
    issueNumber,
    issue.labels,
    statusLabel(next, config.lifecycle?.statusAliases),
  );
}

async function commandPlanValidate(
  commandContext: CommandContext,
  parsed: ParsedArguments,
): Promise<Outcome> {
  rejectUnknownOptions(parsed, ["file"]);
  const file = path.resolve(commandContext.cwd, requiredOption(parsed, "file"));
  const plan = await loadPlan(file);
  return success("Plan structure is valid", {
    epic: plan.epic,
    planDigest: digest(stableJson(plan)),
    tasks: plan.tasks.map((task) => task.id),
  });
}

function currentEpicRecords(
  comments: readonly GitHubComment[],
  issue: number,
  policy: TrustedPolicy,
) {
  const plan = trustedArtifacts(
    comments,
    "epic-plan",
    policy.config.roles.planners,
  )
    .filter(
      ({ artifact, comment }) =>
        artifact.planner === comment.author &&
        artifact.epic === issue &&
        artifact.policySha === policy.commitSha,
    )
    .at(-1);
  const approval =
    plan === undefined
      ? undefined
      : trustedArtifacts(
          comments,
          "epic-approval",
          policy.config.github.humanApprovers,
        )
          .filter(
            ({ artifact, comment }) =>
              artifact.approver === comment.author &&
              artifact.epic === issue &&
              artifact.planDigest === plan.artifact.planDigest,
          )
          .at(-1);
  const checked =
    plan !== undefined &&
    trustedArtifacts(comments, "plan-verdict", policy.config.roles.planCheckers)
      .filter(
        ({ artifact, comment }) =>
          artifact.checker === comment.author &&
          (policy.config.authentication?.mode === "shared-login"
            ? independentWorker(artifact, plan.artifact, "plan-checker")
            : artifact.checker !== plan.artifact.planner) &&
          artifact.epic === issue &&
          artifact.planDigest === plan.artifact.planDigest,
      )
      .at(-1)?.artifact.verdict === "valid";
  return { plan, approval, checked };
}

function validatedEpicContent(artifact: {
  epic: number;
  plan: unknown;
  planDigest: string;
}) {
  const plan = validatePlan(artifact.plan);
  if (plan.epic !== artifact.epic) {
    throw new OutcomeError(
      "MALFORMED",
      "Plan content belongs to a different epic",
    );
  }
  if (digest(stableJson(plan)) !== artifact.planDigest) {
    throw new OutcomeError("MALFORMED", "Plan content digest is invalid");
  }
  return plan;
}

/** Plan order, except that a task never precedes a task it depends on. */
function epicTaskOrder(plan: Plan): Plan["tasks"] {
  const placed = new Set<string>();
  const ordered: Plan["tasks"] = [];
  while (ordered.length < plan.tasks.length) {
    const next = plan.tasks.find(
      (task) =>
        !placed.has(task.id) && task.dependsOn.every((id) => placed.has(id)),
    );
    if (next === undefined) {
      throw new OutcomeError("MALFORMED", "Plan dependencies form a cycle");
    }
    placed.add(next.id);
    ordered.push(next);
  }
  return ordered;
}

// A child link fails closed: any trusted epic-child marks the issue as a child,
// whether or not its plan is still current, so a stale link can never let a
// child ship alone.
function linkedEpicChild(
  comments: readonly GitHubComment[],
  config: PipelineConfig,
) {
  return trustedArtifacts(comments, "epic-child", config.github.humanApprovers)
    .filter(({ artifact, comment }) => artifact.actor === comment.author)
    .at(-1)?.artifact;
}

function trustedEpicChildren(
  comments: readonly GitHubComment[],
  epic: number,
  config: PipelineConfig,
) {
  return trustedArtifacts(
    comments,
    "epic-children",
    config.github.humanApprovers,
  ).filter(
    ({ artifact, comment }) =>
      artifact.actor === comment.author && artifact.epic === epic,
  );
}

type EpicLinkage =
  | { kind: "none" }
  | { kind: "unmaterialized"; planDigest: string }
  | {
      kind: "linked";
      planDigest: string;
      children: Array<{ taskId: string; issue: number }>;
    };

/**
 * The trusted children of an epic: the latest human-approved `epic-children`
 * for the current approved and checked plan, each child carrying a matching
 * `epic-child`. An epic that was materialized for another plan is refused
 * rather than read as a single issue.
 */
async function currentEpicLinkage(
  githubAdapter: GitHubAdapter,
  policy: TrustedPolicy,
  epic: number,
  comments: readonly GitHubComment[],
): Promise<EpicLinkage> {
  const recorded = trustedEpicChildren(comments, epic, policy.config);
  const { plan, approval, checked } = currentEpicRecords(
    comments,
    epic,
    policy,
  );
  if (
    plan === undefined ||
    approval?.artifact.decision !== "approve" ||
    !checked
  ) {
    if (recorded.length === 0) return { kind: "none" };
    throw new OutcomeError(
      "BLOCKED",
      "Epic children are not bound to a current approved and checked plan",
      { epic },
    );
  }
  const planDigest = plan.artifact.planDigest;
  const current = recorded
    .filter(({ artifact }) => artifact.planDigest === planDigest)
    .at(-1)?.artifact;
  if (current === undefined) return { kind: "unmaterialized", planDigest };
  const order = epicTaskOrder(validatedEpicContent(plan.artifact)).map(
    (task) => task.id,
  );
  if (
    current.children.length !== order.length ||
    current.children.some((child, index) => child.taskId !== order[index])
  ) {
    throw new OutcomeError(
      "MALFORMED",
      "Epic children do not follow the plan task order",
      { epic, expected: order },
    );
  }
  for (const child of current.children) {
    const link = linkedEpicChild(
      await githubAdapter.listIssueComments(child.issue),
      policy.config,
    );
    if (
      link?.epic !== epic ||
      link.taskId !== child.taskId ||
      link.planDigest !== planDigest
    ) {
      throw new OutcomeError(
        "BLOCKED",
        "Epic child lacks a matching trusted epic-child link",
        { epic, child: child.issue },
      );
    }
  }
  return { kind: "linked", planDigest, children: current.children };
}

interface LocatedChildRange {
  headSha: string;
  contentDigest: string;
}

/**
 * Finds where a child's range ends when it starts at `cursor`. A record whose
 * base is the cursor is read directly; otherwise the range is found by its
 * content digest, which survives a rebase only when every changed line and
 * hunk start stayed the same.
 */
async function locateChildRange(
  commandContext: CommandContext,
  githubAdapter: GitHubAdapter,
  policy: TrustedPolicy,
  child: number,
  branch: string,
  cursor: string,
  head: string,
): Promise<LocatedChildRange | undefined> {
  if (cursor === head) return undefined;
  const records = trustedArtifacts(
    await githubAdapter.listIssueComments(child),
    "range-record",
    policy.config.roles.builders,
  ).filter(
    ({ artifact, comment }) =>
      artifact.builder === comment.author &&
      artifact.issue === child &&
      artifact.range.branch === branch &&
      artifact.configDigest === policy.configDigest,
  );
  for (const { artifact } of [...records].reverse()) {
    if (
      artifact.range.baseSha === cursor &&
      (await commandContext.git.hasCommit(artifact.range.headSha)) &&
      (await commandContext.git.isAncestor(artifact.range.headSha, head))
    ) {
      return {
        headSha: artifact.range.headSha,
        contentDigest: artifact.range.contentDigest,
      };
    }
  }
  const latest = new Map<string, number>();
  records.forEach(({ artifact }, index) =>
    latest.set(artifact.range.contentDigest, index),
  );
  let found: (LocatedChildRange & { rank: number }) | undefined;
  for (const { sha } of await commandContext.git.rangeCommits(cursor, head)) {
    const contentDigest = await commandContext.git.rangeContentDigest(
      cursor,
      sha,
    );
    const rank = latest.get(contentDigest);
    if (rank !== undefined && (found === undefined || rank > found.rank)) {
      found = { headSha: sha, contentDigest, rank };
    }
  }
  return found === undefined
    ? undefined
    : { headSha: found.headSha, contentDigest: found.contentDigest };
}

interface EpicChainLink {
  issue: number;
  taskId: string;
  range: CommitRange;
}

type EpicChain =
  | { complete: true; links: EpicChainLink[] }
  | {
      complete: false;
      links: EpicChainLink[];
      cursor: string;
      failure: {
        child?: number;
        taskId?: string;
        reason: string;
        code?: string;
        data?: unknown;
        located?: LocatedChildRange;
      };
    };

/**
 * Walks the epic branch from `base`: each child's range must start where the
 * previous one ended and pass `review check`, and the last must end at `head`.
 */
async function epicChain(
  commandContext: CommandContext,
  githubAdapter: GitHubAdapter,
  policy: TrustedPolicy,
  children: ReadonlyArray<{ taskId: string; issue: number }>,
  branch: string,
  base: string,
  head: string,
): Promise<EpicChain> {
  const links: EpicChainLink[] = [];
  let cursor = base;
  for (const child of children) {
    const located = await locateChildRange(
      commandContext,
      githubAdapter,
      policy,
      child.issue,
      branch,
      cursor,
      head,
    );
    const failure = { child: child.issue, taskId: child.taskId };
    if (located === undefined) {
      return {
        complete: false,
        links,
        cursor,
        failure: {
          ...failure,
          reason: "No trusted range for this child starts at the cursor",
        },
      };
    }
    try {
      await checkRange(commandContext, githubAdapter, {
        issue: child.issue,
        branch,
        baseSha: cursor,
        headSha: located.headSha,
      });
    } catch (error) {
      if (!(error instanceof OutcomeError)) throw error;
      return {
        complete: false,
        links,
        cursor,
        failure: {
          ...failure,
          reason: error.outcome.message,
          code: error.outcome.code,
          ...(error.outcome.data === undefined
            ? {}
            : { data: error.outcome.data }),
          located,
        },
      };
    }
    links.push({
      issue: child.issue,
      taskId: child.taskId,
      range: {
        branch,
        baseSha: cursor,
        headSha: located.headSha,
        contentDigest: located.contentDigest,
      },
    });
    cursor = located.headSha;
  }
  if (cursor !== head) {
    return {
      complete: false,
      links,
      cursor,
      failure: { reason: "The branch has commits after the last child range" },
    };
  }
  return { complete: true, links };
}

function epicChildBody(
  epic: number,
  planDigest: string,
  task: Plan["tasks"][number],
) {
  return [
    `Part of #${epic}`,
    "",
    `Task \`${task.id}\` of epic plan \`${planDigest}\`.`,
    "",
    "## Acceptance criteria (untrusted narrative)",
    "",
    ...task.acceptanceCriteria.map((criterion) => `- ${criterion}`),
    "",
    "## Commands (untrusted narrative)",
    "",
    ...(task.commands.length === 0
      ? ["- none"]
      : task.commands.map((name) => `- \`${name}\``)),
  ].join("\n");
}

async function commandEpicMaterialize(
  commandContext: CommandContext,
  parsed: ParsedArguments,
): Promise<Outcome> {
  rejectUnknownOptions(parsed, ["epic", "dry-run"]);
  const epic = integerOption(parsed, "epic");
  const githubAdapter = await github(commandContext);
  const [policy, actor, comments, epicIssue] = await Promise.all([
    resolveDefaultPolicy(githubAdapter),
    githubAdapter.currentActor(),
    githubAdapter.listIssueComments(epic),
    githubAdapter.getIssue(epic),
  ]);
  const { roles } = policy.config;
  if (
    !policy.config.github.humanApprovers.includes(actor) ||
    [
      ...roles.builders,
      ...roles.reviewers,
      ...roles.planners,
      ...roles.planCheckers,
    ].includes(actor)
  ) {
    throw new OutcomeError(
      "UNAUTHORIZED",
      "Only a human approver outside the agent roles materializes an epic",
    );
  }
  if (epicIssue.state.toLowerCase() !== "open") {
    throw new OutcomeError("BLOCKED", "Epic issue is closed", { epic });
  }
  const { plan, approval, checked } = currentEpicRecords(
    comments,
    epic,
    policy,
  );
  if (plan === undefined) {
    throw new OutcomeError("BLOCKED", "No current trusted epic plan exists");
  }
  if (approval?.artifact.decision !== "approve") {
    throw new OutcomeError("BLOCKED", "Current plan lacks human approval");
  }
  if (!checked) {
    throw new OutcomeError(
      "BLOCKED",
      "Current plan lacks an independent approving plan verdict",
    );
  }
  const planDigest = plan.artifact.planDigest;
  const order = epicTaskOrder(validatedEpicContent(plan.artifact));
  const existing = new Map<string, number>();
  const adoptable = new Map<string, number>();
  const childLabels = new Map<number, readonly string[]>();
  for (const resource of await githubAdapter.listOpenIssueResources()) {
    if (
      resource.isPullRequest ||
      resource.number === epic ||
      !resource.body.startsWith(`Part of #${epic}\n`)
    ) {
      continue;
    }
    const link = linkedEpicChild(
      await githubAdapter.listIssueComments(resource.number),
      policy.config,
    );
    if (link === undefined) {
      // A child whose link post was interrupted is adopted, never duplicated.
      const task = order.find(
        (candidate) =>
          resource.author === actor &&
          resource.title === candidate.title &&
          resource.body === epicChildBody(epic, planDigest, candidate),
      );
      if (task !== undefined && !adoptable.has(task.id)) {
        adoptable.set(task.id, resource.number);
        childLabels.set(resource.number, resource.labels);
      }
      continue;
    }
    if (link.epic !== epic) continue;
    if (link.planDigest !== planDigest) {
      throw new OutcomeError(
        "CONFLICT",
        "A child of this epic is bound to a different plan digest",
        { epic, child: resource.number, planDigest: link.planDigest },
      );
    }
    if (existing.has(link.taskId)) {
      throw new OutcomeError(
        "CONFLICT",
        "Two child issues are bound to one plan task",
        {
          epic,
          taskId: link.taskId,
          children: [existing.get(link.taskId), resource.number],
        },
      );
    }
    existing.set(link.taskId, resource.number);
    childLabels.set(resource.number, resource.labels);
  }
  const unknown = [...existing.keys()].filter(
    (taskId) => !order.some((task) => task.id === taskId),
  );
  if (unknown.length > 0) {
    throw new OutcomeError(
      "CONFLICT",
      "A child of this epic is bound to a task outside the plan",
      { epic, taskIds: unknown },
    );
  }
  const recorded = trustedEpicChildren(comments, epic, policy.config)
    .filter(({ artifact }) => artifact.planDigest === planDigest)
    .at(-1)?.artifact;
  // Only open issues are scanned, so a recorded child that was closed by hand
  // would otherwise be recreated as a second child for the same task.
  const missing = (recorded?.children ?? []).filter(
    ({ taskId, issue }) => existing.get(taskId) !== issue,
  );
  if (missing.length > 0) {
    throw new OutcomeError(
      "BLOCKED",
      "A recorded child of this epic is no longer an open child linked to its task; reopen it before materializing again",
      { epic, children: missing },
    );
  }
  const plannedChildren = order.map((task) => ({
    taskId: task.id,
    issue: existing.get(task.id) ?? adoptable.get(task.id),
    linked: existing.has(task.id),
  }));
  await assertPolicyCurrent(githubAdapter, policy);
  if (booleanOption(parsed, "dry-run")) {
    return planned("Epic materialization", {
      epic,
      planDigest,
      children: plannedChildren.map(({ taskId, issue }) =>
        issue === undefined ? { taskId, create: true } : { taskId, issue },
      ),
    });
  }
  const children: Array<{ taskId: string; issue: number }> = [];
  const created: number[] = [];
  for (const [index, task] of order.entries()) {
    const entry = plannedChildren[index]!;
    let issue = entry.issue;
    let labels = issue === undefined ? [] : childLabels.get(issue)!;
    if (issue === undefined) {
      // Every child guard keys on the epic-child link, so a child stays with
      // a human until its link exists; an interrupted run never leaves an
      // unlinked child an agent could route, claim, or open alone.
      const child = await githubAdapter.createIssue({
        title: task.title,
        body: epicChildBody(epic, planDigest, task),
        labels: [
          statusLabel(
            "ready-for-human",
            policy.config.lifecycle?.statusAliases,
          ),
        ],
      });
      issue = child.number;
      labels = child.labels;
      created.push(issue);
    }
    if (!entry.linked) {
      await postCommentRecover(
        githubAdapter,
        issue,
        encodeArtifact(
          "epic-child",
          EpicChildSchema.parse({
            version: 1,
            kind: "epic-child",
            epic,
            taskId: task.id,
            planDigest,
            actor,
            createdAt: commandContext.clock.now().toISOString(),
          }),
        ),
        actor,
      );
    }
    if (
      stateFromLabels(labels, policy.config.lifecycle?.statusAliases) ===
      "ready-for-human"
    ) {
      await githubAdapter.transitionStatusLabel(
        issue,
        labels,
        statusLabel("ready-for-agent", policy.config.lifecycle?.statusAliases),
      );
    }
    children.push({ taskId: task.id, issue });
  }
  const unchanged =
    recorded !== undefined &&
    stableJson(recorded.children) === stableJson(children);
  if (!unchanged) {
    await postCommentRecover(
      githubAdapter,
      epic,
      encodeArtifact(
        "epic-children",
        EpicChildrenSchema.parse({
          version: 1,
          kind: "epic-children",
          epic,
          planDigest,
          actor,
          children,
          createdAt: commandContext.clock.now().toISOString(),
        }),
      ),
      actor,
    );
  }
  // `check epic-plan` parks the epic for this human step; the epic lane can
  // only claim it once it is ready for an agent again.
  if (
    stateFromLabels(
      epicIssue.labels,
      policy.config.lifecycle?.statusAliases,
    ) === "ready-for-human"
  ) {
    await githubAdapter.transitionStatusLabel(
      epic,
      epicIssue.labels,
      statusLabel("ready-for-agent", policy.config.lifecycle?.statusAliases),
    );
  }
  return success(
    created.length === 0 && unchanged
      ? "Epic children are idempotently materialized"
      : "Epic children materialized",
    {
      epic,
      planDigest,
      children,
      created,
      idempotent: created.length === 0 && unchanged,
    },
  );
}

async function commandPlanEpicInspect(
  commandContext: CommandContext,
  parsed: ParsedArguments,
): Promise<Outcome> {
  rejectUnknownOptions(parsed, ["issue"]);
  const issueNumber = integerOption(parsed, "issue");
  if (!Number.isSafeInteger(issueNumber)) {
    throw new OutcomeError(
      "INVALID_INPUT",
      "--issue must be a safe positive integer",
    );
  }
  const githubAdapter = await github(commandContext);
  const [policy, issue, comments] = await Promise.all([
    resolveDefaultPolicy(githubAdapter),
    githubAdapter.getIssue(issueNumber),
    githubAdapter.listIssueComments(issueNumber),
  ]);
  const { plan, approval } = currentEpicRecords(comments, issueNumber, policy);
  const content =
    plan === undefined ? undefined : validatedEpicContent(plan.artifact);
  await assertPolicyCurrent(githubAdapter, policy);
  return success(
    "Persisted epic plan inspected; semantic correctness is not asserted",
    {
      issue: issueNumber,
      policy,
      plan:
        plan === undefined
          ? {
              state: "absent",
              reason: "No trusted proposal exists for the current policy",
            }
          : {
              state: "present",
              content,
              planDigest: plan.artifact.planDigest,
              planner: plan.artifact.planner,
              policySha: plan.artifact.policySha,
              commentId: plan.comment.id,
              createdAt: plan.comment.createdAt,
            },
      approval:
        approval === undefined
          ? {
              state: "absent",
              reason:
                plan === undefined
                  ? "No current trusted plan"
                  : "No matching human decision",
            }
          : {
              state:
                approval.artifact.decision === "approve"
                  ? "approved"
                  : "rejected",
              approver: approval.artifact.approver,
              planDigest: approval.artifact.planDigest,
              commentId: approval.comment.id,
              createdAt: approval.comment.createdAt,
            },
      semanticReview: "not-asserted",
      untrusted: {
        issue: { number: issue.number, title: issue.title, body: issue.body },
      },
    },
  );
}

async function commandPlanEpicPropose(
  commandContext: CommandContext,
  parsed: ParsedArguments,
): Promise<Outcome> {
  rejectUnknownOptions(parsed, ["issue", "file", "plan-json", "dry-run"]);
  const issueNumber = integerOption(parsed, "issue");
  const inline = option(parsed, "plan-json");
  const file = option(parsed, "file");
  if ((inline === undefined) === (file === undefined)) {
    throw new OutcomeError(
      "INVALID_INPUT",
      "Supply exactly one of --plan-json or --file",
    );
  }
  let plan: ReturnType<typeof validatePlan>;
  if (inline !== undefined) {
    if (Buffer.byteLength(inline, "utf8") > 48 * 1024) {
      throw new OutcomeError(
        "INVALID_INPUT",
        "Inline plan exceeds the 48 KiB proposal limit",
      );
    }
    let value: unknown;
    try {
      value = JSON.parse(inline);
    } catch {
      throw new OutcomeError("MALFORMED", "Inline plan is not valid JSON");
    }
    plan = validatePlan(value);
  } else {
    plan = await loadPlan(
      path.resolve(commandContext.cwd, requiredOption(parsed, "file")),
    );
  }
  if (Buffer.byteLength(stableJson(plan), "utf8") > 48 * 1024) {
    throw new OutcomeError(
      "INVALID_INPUT",
      "Structured plan exceeds the 48 KiB proposal limit",
    );
  }
  if (plan.epic !== issueNumber) {
    throw new OutcomeError("MALFORMED", "Plan epic does not match issue");
  }
  const githubAdapter = await github(commandContext);
  const [policy, actor, issue] = await Promise.all([
    resolveDefaultPolicy(githubAdapter),
    githubAdapter.currentActor(),
    githubAdapter.getIssue(issueNumber),
  ]);
  requireRole(actor, policy.config.roles.planners, "planner");
  if (issue.state.toLowerCase() !== "open") {
    throw new OutcomeError("BLOCKED", "Epic issue is not open");
  }
  const artifact = EpicPlanSchema.parse({
    version: 1,
    kind: "epic-plan",
    ...workerIdentity(commandContext, policy, "planner"),
    epic: issueNumber,
    planner: actor,
    plan,
    planDigest: digest(stableJson(plan)),
    policySha: policy.commitSha,
    createdAt: commandContext.clock.now().toISOString(),
  });
  await assertPolicyCurrent(githubAdapter, policy);
  if (booleanOption(parsed, "dry-run")) {
    return planned("Epic plan post", { artifact });
  }
  await postCommentRecover(
    githubAdapter,
    issueNumber,
    encodeArtifact("epic-plan", artifact),
    actor,
  );
  await recordIssueState(
    githubAdapter,
    issueNumber,
    "ready-for-human",
    policy.config,
  );
  return success("Epic plan posted", { artifact });
}

async function commandPlanEpicApprove(
  commandContext: CommandContext,
  parsed: ParsedArguments,
): Promise<Outcome> {
  rejectUnknownOptions(parsed, ["issue", "digest", "decision", "dry-run"]);
  const issueNumber = integerOption(parsed, "issue");
  const planDigest = requiredOption(parsed, "digest");
  if (!/^[0-9a-f]{64}$/.test(planDigest)) {
    throw new OutcomeError("INVALID_INPUT", "Plan digest is invalid");
  }
  const githubAdapter = await github(commandContext);
  const [policy, actor, comments] = await Promise.all([
    resolveDefaultPolicy(githubAdapter),
    githubAdapter.currentActor(),
    githubAdapter.listIssueComments(issueNumber),
  ]);
  if (!policy.config.github.humanApprovers.includes(actor)) {
    throw new OutcomeError("UNAUTHORIZED", "Actor is not a human approver");
  }
  const plans = trustedArtifacts(
    comments,
    "epic-plan",
    policy.config.roles.planners,
  ).filter(
    ({ artifact, comment }) =>
      artifact.planner === comment.author &&
      artifact.policySha === policy.commitSha &&
      artifact.epic === issueNumber &&
      artifact.planDigest === planDigest,
  );
  if (plans.length !== 1) {
    throw new OutcomeError(
      "BLOCKED",
      "Approval must reference exactly one trusted plan",
    );
  }
  const decision = option(parsed, "decision", "approve");
  if (decision !== "approve" && decision !== "reject") {
    throw new OutcomeError("INVALID_INPUT", "Plan decision is invalid");
  }
  const artifact = EpicApprovalSchema.parse({
    version: 1,
    kind: "epic-approval",
    epic: issueNumber,
    planDigest,
    approver: actor,
    decision,
    createdAt: commandContext.clock.now().toISOString(),
  });
  await assertPolicyCurrent(githubAdapter, policy);
  if (booleanOption(parsed, "dry-run")) {
    return planned("Epic approval post", { artifact });
  }
  await postCommentRecover(
    githubAdapter,
    issueNumber,
    encodeArtifact("epic-approval", artifact),
    actor,
  );
  const issue = await githubAdapter.getIssue(issueNumber);
  const current = currentEpicRecords(comments, issueNumber, policy);
  await githubAdapter.transitionStatusLabel(
    issueNumber,
    issue.labels,
    statusLabel(
      decision === "approve" &&
        !(current.checked && current.plan?.artifact.planDigest === planDigest)
        ? "ready-for-agent"
        : "ready-for-human",
      policy.config.lifecycle?.statusAliases,
    ),
  );
  return success("Epic approval recorded", { artifact });
}

async function commandCheckEpicPlan(
  commandContext: CommandContext,
  parsed: ParsedArguments,
): Promise<Outcome> {
  rejectUnknownOptions(parsed, ["issue", "dry-run"]);
  const issueNumber = integerOption(parsed, "issue");
  const githubAdapter = await github(commandContext);
  const [policy, actor, comments] = await Promise.all([
    resolveDefaultPolicy(githubAdapter),
    githubAdapter.currentActor(),
    githubAdapter.listIssueComments(issueNumber),
  ]);
  requireRole(actor, policy.config.roles.planCheckers, "plan checker");
  const { plan: latestPlan, approval: latestApproval } = currentEpicRecords(
    comments,
    issueNumber,
    policy,
  );
  if (latestPlan === undefined) {
    throw new OutcomeError("BLOCKED", "No trusted epic plan exists");
  }
  const identity = workerIdentity(commandContext, policy, "plan-checker");
  if (
    policy.config.authentication?.mode === "shared-login"
      ? !independentWorker(identity, latestPlan.artifact, "plan-checker")
      : latestPlan.artifact.planner === actor
  ) {
    throw new OutcomeError("UNAUTHORIZED", "Planner cannot check its own plan");
  }
  if (latestApproval?.artifact.decision !== "approve") {
    throw new OutcomeError("BLOCKED", "Latest plan lacks human approval");
  }
  const plan = validatedEpicContent(latestPlan.artifact);
  const unknownCommands = plan.tasks.flatMap((task) =>
    task.commands.filter((name) => !(name in policy.config.commands)),
  );
  if (unknownCommands.length > 0) {
    throw new OutcomeError("BLOCKED", "Plan references undeclared commands", {
      unknownCommands,
    });
  }
  const artifact = PlanVerdictSchema.parse({
    version: 1,
    kind: "plan-verdict",
    ...identity,
    epic: issueNumber,
    planDigest: latestPlan.artifact.planDigest,
    checker: actor,
    verdict: "valid",
    createdAt: commandContext.clock.now().toISOString(),
  });
  await assertPolicyCurrent(githubAdapter, policy);
  if (booleanOption(parsed, "dry-run")) {
    return planned("Plan validation post", { artifact });
  }
  await postCommentRecover(
    githubAdapter,
    issueNumber,
    encodeArtifact("plan-verdict", artifact),
    actor,
  );
  await recordIssueState(
    githubAdapter,
    issueNumber,
    "ready-for-human",
    policy.config,
  );
  return success(
    "Epic plan validated; a human approver runs epic materialize to create its child issues",
    { artifact },
  );
}

async function claimOperation(
  commandContext: CommandContext,
  parsed: ParsedArguments,
  action: "acquire" | "release" | "status" | "renew",
): Promise<Outcome> {
  rejectUnknownOptions(parsed, ["issue", "pr", "lane-nonce", "dry-run"]);
  const issueNumber = integerOption(parsed, "issue");
  const githubAdapter = await github(commandContext);
  const prNumber =
    option(parsed, "pr") === undefined
      ? undefined
      : integerOption(parsed, "pr");
  const policy = await resolveBuilderPolicy(githubAdapter, prNumber);
  const [issue, comments] = await Promise.all([
    githubAdapter.getIssue(issueNumber),
    githubAdapter.listIssueComments(issueNumber),
  ]);
  const now = commandContext.clock.now();
  const claimState = resolveClaimState(
    comments,
    issueNumber,
    policy.config,
    policy.commitSha,
    policy.configDigest,
    now,
  );
  const live = claimState.live;
  if (action === "status") {
    // `lapsed` is reported separately from an empty `live` on purpose: an
    // abandoned lane and a never-claimed one are opposite situations, and a
    // reader that cannot tell them apart cannot pick the right remedy.
    // Workers have no trustworthy clock, so liveness comes from the CLI clock.
    const withLiveness = (claim: LiveClaim, isLive: boolean) => ({
      ...claim,
      live: isLive,
      remainingSeconds: isLive
        ? Math.max(
            0,
            Math.floor((Date.parse(claim.expiresAt) - now.getTime()) / 1_000),
          )
        : 0,
    });
    return success("Claim status inspected", {
      issue: issueNumber,
      now: now.toISOString(),
      winner: live[0] === undefined ? undefined : withLiveness(live[0], true),
      contenders: live.slice(1).map((claim) => withLiveness(claim, true)),
      lapsed: claimState.lapsed.map((claim) => withLiveness(claim, false)),
      released: claimState.released.map((claim) => withLiveness(claim, false)),
      abandoned: live.length === 0 && claimState.lapsed.length > 0,
      policySha: policy.commitSha,
    });
  }
  const actor = await githubAdapter.currentActor();
  requireRole(actor, policy.config.roles.builders, "builder");
  if (
    action === "acquire" &&
    operatorLaneForIssue(comments, issueNumber, policy.config) !== undefined
  ) {
    throw new OutcomeError(
      "BLOCKED",
      "Operator lanes cannot be claimed by builders",
    );
  }
  const laneNonce =
    option(parsed, "lane-nonce") ??
    (action === "acquire"
      ? randomUUID()
      : requiredOption(parsed, "lane-nonce"));
  if (action === "renew" && option(parsed, "lane-nonce") === undefined) {
    throw new OutcomeError(
      "INVALID_INPUT",
      "Renewal requires the --lane-nonce of the claim being renewed",
    );
  }
  if (!/^[0-9a-f-]{36}$/i.test(laneNonce)) {
    throw new OutcomeError("INVALID_INPUT", "Lane nonce must be a UUID");
  }
  const own =
    live[0]?.actor === actor && live[0]?.laneNonce === laneNonce
      ? live[0]
      : undefined;
  if (action === "acquire" && own !== undefined) {
    if (
      !booleanOption(parsed, "dry-run") &&
      prNumber === undefined &&
      stateFromLabels(issue.labels, policy.config.lifecycle?.statusAliases) ===
        "ready-for-agent"
    ) {
      await githubAdapter.transitionStatusLabel(
        issueNumber,
        issue.labels,
        "status:claimed",
      );
    }
    return success("Claim acquisition is idempotently satisfied", {
      issue: issueNumber,
      claim: own,
      idempotent: true,
    });
  }
  if (action === "release") {
    if (own === undefined) {
      const released = trustedArtifacts(
        comments,
        "claim",
        policy.config.roles.builders,
      ).some(
        ({ artifact, comment }) =>
          artifact.action === "release" &&
          artifact.actor === comment.author &&
          artifact.actor === actor &&
          artifact.issue === issueNumber &&
          artifact.laneNonce === laneNonce &&
          artifact.configDigest === policy.configDigest,
      );
      if (released) {
        if (
          !booleanOption(parsed, "dry-run") &&
          prNumber === undefined &&
          live.length === 0 &&
          ["claimed", "building", "repair"].includes(
            stateFromLabels(
              issue.labels,
              policy.config.lifecycle?.statusAliases,
            ),
          )
        ) {
          await githubAdapter.transitionStatusLabel(
            issueNumber,
            issue.labels,
            statusLabel(
              "ready-for-agent",
              policy.config.lifecycle?.statusAliases,
            ),
          );
        }
        return success("Claim release is already recorded", {
          issue: issueNumber,
          laneNonce,
          idempotent: true,
        });
      }
      throw new OutcomeError(
        "UNAUTHORIZED",
        "No live claim belongs to this actor and lane nonce",
      );
    }
    const release = {
      version: 2 as const,
      kind: "claim" as const,
      action: "release" as const,
      issue: issueNumber,
      actor,
      laneNonce,
      tokenNonce: own.tokenNonce,
      createdAt: now.toISOString(),
      expiresAt: own.expiresAt,
      policySha: policy.commitSha,
      configDigest: policy.configDigest,
    };
    await assertPolicyCurrent(githubAdapter, policy);
    if (booleanOption(parsed, "dry-run")) {
      return planned("Claim release", { release });
    }
    await postCommentRecover(
      githubAdapter,
      issueNumber,
      claimComment(release),
      actor,
    );
    const releasedState = resolveClaimState(
      await githubAdapter.listIssueComments(issueNumber),
      issueNumber,
      policy.config,
      policy.commitSha,
      policy.configDigest,
      commandContext.clock.now(),
    );
    if (
      !releasedState.released.some(
        (claim) => claim.tokenNonce === own.tokenNonce,
      )
    ) {
      throw new OutcomeError("UNKNOWN", "Claim release failed read-back");
    }
    const readBack = releasedState.live;
    if (
      prNumber === undefined &&
      readBack.length === 0 &&
      ["claimed", "building", "repair"].includes(
        stateFromLabels(issue.labels, policy.config.lifecycle?.statusAliases),
      )
    ) {
      await assertPolicyCurrent(githubAdapter, policy);
      await githubAdapter.transitionStatusLabel(
        issueNumber,
        issue.labels,
        statusLabel("ready-for-agent", policy.config.lifecycle?.statusAliases),
      );
    }
    return success("Claim released", { issue: issueNumber, release });
  }
  if (action === "renew") {
    if (own === undefined) {
      throw new OutcomeError(
        "UNAUTHORIZED",
        "No live claim belongs to this actor and lane nonce",
        {
          remedy:
            "A lapsed claim is not renewable; acquire again, which records a fresh claim",
        },
      );
    }
    await assertPolicyCurrent(githubAdapter, policy);
    const currentComments = await githubAdapter.listIssueComments(issueNumber);
    const renewalTime = commandContext.clock.now();
    const current = resolveLiveClaims(
      currentComments,
      issueNumber,
      policy.config,
      policy.commitSha,
      policy.configDigest,
      renewalTime,
    )[0];
    if (current?.tokenNonce !== own.tokenNonce) {
      throw new OutcomeError("STALE", "Claim changed or lapsed before renewal");
    }
    const heartbeat = currentComments.find(
      (comment) => comment.id === current.renewalCommentId,
    );
    const previous =
      heartbeat === undefined
        ? undefined
        : decodeArtifact(heartbeat.body, "claim");
    const renewal = ClaimRenewalRecordSchema.parse({
      version: 3,
      kind: "claim",
      action: "renew",
      issue: issueNumber,
      actor,
      laneNonce,
      tokenNonce: own.tokenNonce,
      acquisitionCommentId: current.commentId,
      createdAt: previous?.createdAt ?? renewalTime.toISOString(),
      renewedAt: renewalTime.toISOString(),
      previousExpiresAt: current.expiresAt,
      expiresAt: new Date(
        renewalTime.getTime() +
          policy.config.issuePolicy.claimTtlSeconds * 1_000,
      ).toISOString(),
      renewalCount: (current.renewalCount ?? 0) + 1,
      policySha: policy.commitSha,
      configDigest: policy.configDigest,
    });
    if (Date.parse(renewal.expiresAt) <= Date.parse(current.expiresAt)) {
      throw new OutcomeError(
        "STALE",
        "Renewal clock did not advance the claim window",
      );
    }
    if (booleanOption(parsed, "dry-run")) {
      return planned("Claim renewal", { renewal });
    }
    const body = claimComment(renewal);
    if (heartbeat === undefined) {
      await postCommentRecover(githubAdapter, issueNumber, body, actor);
    } else {
      await githubAdapter.updateComment(
        heartbeat.id,
        body,
        actor,
        heartbeat.body,
      );
    }
    const renewedComments = await githubAdapter.listIssueComments(issueNumber);
    const renewedState = resolveClaimState(
      renewedComments,
      issueNumber,
      policy.config,
      policy.commitSha,
      policy.configDigest,
      commandContext.clock.now(),
    );
    const stored = [...renewedState.live, ...renewedState.lapsed].find(
      (claim) => claim.tokenNonce === own.tokenNonce,
    );
    if (
      stored?.heartbeatOutsideWindow === true &&
      renewedComments.some(
        (comment) =>
          comment.id === stored.renewalCommentId &&
          comment.author === actor &&
          comment.body === body,
      )
    ) {
      throw new OutcomeError(
        "STALE",
        "Renewal was stored outside the claim window and did not extend it",
        {
          remedy:
            "Renew again while the claim is live, or acquire again once it lapses",
        },
      );
    }
    const renewed = renewedState.live[0];
    if (
      renewed?.tokenNonce !== own.tokenNonce ||
      renewed.expiresAt !== renewal.expiresAt ||
      renewed.renewalCount !== renewal.renewalCount ||
      !renewedComments.some(
        (comment) =>
          comment.id === renewed.renewalCommentId &&
          comment.author === actor &&
          comment.body === body,
      )
    ) {
      throw new OutcomeError("UNKNOWN", "Claim renewal failed read-back");
    }
    return success("Claim renewed", { issue: issueNumber, claim: renewed });
  }
  // An epic child returns to repair after its claim was released at the end of
  // a lane, so its next claim needs no lapse to resume the repair.
  if (
    prNumber === undefined &&
    stateFromLabels(issue.labels, policy.config.lifecycle?.statusAliases) !==
      "ready-for-agent" &&
    !(
      (claimState.lapsed.length > 0 ||
        linkedEpicChild(comments, policy.config) !== undefined) &&
      ["claimed", "planned", "building", "repair"].includes(
        stateFromLabels(issue.labels, policy.config.lifecycle?.statusAliases),
      )
    ) &&
    live.length === 0
  ) {
    throw new OutcomeError("BLOCKED", "Issue is not ready for claim");
  }
  if (live.length > 0) {
    throw new OutcomeError("CONFLICT", "Issue has a live claim", {
      winner: live[0],
    });
  }
  const tokenNonce = randomUUID();
  const expiresAt = new Date(
    now.getTime() + policy.config.issuePolicy.claimTtlSeconds * 1_000,
  );
  const acquire = {
    version: 2 as const,
    kind: "claim" as const,
    action: "acquire" as const,
    issue: issueNumber,
    actor,
    laneNonce,
    tokenNonce,
    createdAt: now.toISOString(),
    expiresAt: expiresAt.toISOString(),
    policySha: policy.commitSha,
    configDigest: policy.configDigest,
  };
  await assertPolicyCurrent(githubAdapter, policy);
  if (booleanOption(parsed, "dry-run")) {
    return planned("Claim acquisition", { acquire });
  }
  await postCommentRecover(
    githubAdapter,
    issueNumber,
    claimComment(acquire),
    actor,
  );
  const resolved = resolveLiveClaims(
    await githubAdapter.listIssueComments(issueNumber),
    issueNumber,
    policy.config,
    policy.commitSha,
    policy.configDigest,
    commandContext.clock.now(),
  );
  const winner = resolved[0];
  if (winner?.tokenNonce !== tokenNonce) {
    const cleanup = {
      ...acquire,
      action: "release" as const,
      createdAt: commandContext.clock.now().toISOString(),
    };
    await postCommentRecover(
      githubAdapter,
      issueNumber,
      claimComment(cleanup),
      actor,
    );
    const cleaned = resolveLiveClaims(
      await githubAdapter.listIssueComments(issueNumber),
      issueNumber,
      policy.config,
      policy.commitSha,
      policy.configDigest,
      commandContext.clock.now(),
    );
    if (cleaned.some((claim) => claim.tokenNonce === tokenNonce)) {
      throw new OutcomeError("UNKNOWN", "Losing claim cleanup failed");
    }
    throw new OutcomeError("CONFLICT", "Claim race was lost", { winner });
  }
  if (prNumber === undefined) {
    await assertPolicyCurrent(githubAdapter, policy);
    await githubAdapter.transitionStatusLabel(
      issueNumber,
      issue.labels,
      "status:claimed",
    );
  }
  return success("Claim acquired", { issue: issueNumber, claim: winner });
}

async function assertBuildReady(
  commandContext: CommandContext,
  issueNumber: number,
  laneNonce: string,
  prNumber?: number,
  mode:
    | "clean"
    | "dirty"
    | "commit"
    | "sync"
    | "resume"
    | "merge"
    | "range" = "clean",
): Promise<{
  policy: TrustedPolicy;
  github: GitHubAdapter;
  issue: GitHubIssue;
  actor: string;
  sha: string;
  branch: string;
  claim: ReturnType<typeof resolveLiveClaims>[number];
  comments: GitHubComment[];
}> {
  if (mode === "clean" || mode === "range") {
    await commandContext.git.assertClean();
  } else if (
    (mode === "sync" || mode === "resume") &&
    !(await commandContext.git.isClean())
  ) {
    const root = await commandContext.git.root();
    if (
      !authorizeManagedDirtyResume({
        action: mode === "sync" ? "sync" : "prepare",
        issue: issueNumber,
        laneNonce,
        worktree: await realpath(root),
        role: "builder",
      })
    ) {
      throw new OutcomeError(
        "DIRTY",
        "Dirty worktrees may resume only through their matching managed builder stage",
      );
    }
  }
  if (["resume", "commit", "dirty"].includes(mode))
    await commandContext.git.assertNoOperation();
  if (!["sync", "merge"].includes(mode)) {
    await commandContext.git.assertNoSyncWork();
  }
  const githubAdapter = await github(commandContext);
  const policy = await resolveBuilderPolicy(githubAdapter, prNumber);
  const [actor, issue, comments] = await Promise.all([
    githubAdapter.currentActor(),
    githubAdapter.getIssue(issueNumber),
    githubAdapter.listIssueComments(issueNumber),
  ]);
  requireRole(actor, policy.config.roles.builders, "builder");
  if (
    operatorLaneForIssue(comments, issueNumber, policy.config) !== undefined
  ) {
    throw new OutcomeError(
      "BLOCKED",
      "Operator lanes cannot be built by role agents",
    );
  }
  const claims = resolveLiveClaims(
    comments,
    issueNumber,
    policy.config,
    policy.commitSha,
    policy.configDigest,
    commandContext.clock.now(),
  );
  if (claims[0]?.actor !== actor || claims[0]?.laneNonce !== laneNonce) {
    throw new OutcomeError(
      "UNAUTHORIZED",
      "Builder does not own the unique live lane claim",
      { claims },
    );
  }
  const state = stateFromLabels(
    issue.labels,
    policy.config.lifecycle?.statusAliases,
  );
  if (
    !["claimed", "planned", "building", "repair", "review"].includes(state) &&
    !(state === "ready-to-ship" && mode === "sync" && prNumber !== undefined)
  ) {
    throw new OutcomeError(
      "BLOCKED",
      "Issue is not in a buildable lifecycle state",
    );
  }
  const sha = await commandContext.git.headSha();
  // A trusted base missing from the local object store cannot be an ancestor
  // of the local head; it means the base moved, not that Git is broken. A
  // range is bound by its own base and content instead, so a moved default
  // branch does not force a rebase before verification.
  if (
    mode !== "sync" &&
    mode !== "merge" &&
    mode !== "commit" &&
    mode !== "range" &&
    !(
      (await commandContext.git.hasCommit(policy.commitSha)) &&
      (await commandContext.git.isAncestor(policy.commitSha, sha))
    )
  ) {
    throw new OutcomeError(
      "MOVED",
      "Builder head is not descended from trusted policy SHA",
    );
  }
  const branch = await commandContext.git.branch();
  if (branch === "" || branch === policy.refName) {
    throw new OutcomeError("BLOCKED", "Build requires a non-default branch");
  }
  return {
    policy,
    github: githubAdapter,
    issue,
    actor,
    sha,
    branch,
    claim: claims[0],
    comments,
  };
}

function refuseEpicChild(ready: {
  comments: readonly GitHubComment[];
  policy: TrustedPolicy;
  issue: GitHubIssue;
}): void {
  const link = linkedEpicChild(ready.comments, ready.policy.config);
  if (link !== undefined) {
    throw new OutcomeError(
      "BLOCKED",
      `Child of epic #${link.epic} lands inside the epic lane`,
      { issue: ready.issue.number, epic: link.epic, taskId: link.taskId },
    );
  }
}

async function commandBuildCommit(
  commandContext: CommandContext,
  parsed: ParsedArguments,
): Promise<Outcome> {
  rejectUnknownOptions(parsed, [
    "issue",
    "lane-nonce",
    "message",
    "paths",
    "pr",
  ]);
  const paths = listOption(parsed, "paths");
  const message = requiredOption(parsed, "message");
  if (
    paths.length === 0 ||
    paths.some(
      (file) =>
        file === "" ||
        path.isAbsolute(file) ||
        file
          .split(/[\\/]/)
          .some((segment) =>
            ["", ".", "..", ".git", ".agent-pipeline"].includes(segment),
          ) ||
        /[\0\r\n]/.test(file),
    )
  ) {
    throw new OutcomeError(
      "INVALID_INPUT",
      "--paths must list explicit repository-relative files, excluding pipeline state",
    );
  }
  let ready = await assertBuildReady(
    commandContext,
    integerOption(parsed, "issue"),
    requiredOption(parsed, "lane-nonce"),
    option(parsed, "pr") === undefined
      ? undefined
      : integerOption(parsed, "pr"),
    "commit",
  );
  if (
    path.resolve(commandContext.cwd) !==
    path.resolve(await commandContext.git.root())
  ) {
    throw new OutcomeError(
      "BLOCKED",
      "Scoped commits must run from the worktree root",
    );
  }
  const dirty = await commandContext.git.dirtyPaths();
  const requested = [...new Set(paths)].sort();
  if (stableJson(dirty) !== stableJson(requested)) {
    throw new OutcomeError(
      "BLOCKED",
      "Dirty paths must exactly match the explicit issue scope",
      {
        dirty,
        requested,
      },
    );
  }
  let synchronization: unknown;
  if (
    !(await commandContext.git.hasCommit(ready.policy.commitSha)) ||
    !(await commandContext.git.isAncestor(ready.policy.commitSha, ready.sha))
  ) {
    refuseEpicChild(ready);
    const synced = await commandBuildSync(commandContext, parsed, true);
    if (!synced.ok)
      throw new OutcomeError(synced.code, synced.message, synced.data);
    synchronization = synced.data;
    ready = await assertBuildReady(
      commandContext,
      ready.issue.number,
      requiredOption(parsed, "lane-nonce"),
      option(parsed, "pr") === undefined
        ? undefined
        : integerOption(parsed, "pr"),
      "dirty",
    );
    const remaining = await commandContext.git.dirtyPaths();
    if (stableJson(remaining) !== stableJson(requested)) {
      throw new OutcomeError(
        "BLOCKED",
        "Dirty paths must exactly match the explicit issue scope",
        { dirty: remaining, requested, synchronization },
      );
    }
  }
  const identity = await ready.github.currentActorIdentity();
  if (identity.login !== ready.actor) {
    throw new OutcomeError(
      "UNAUTHORIZED",
      "Commit identity differs from the validated builder actor",
    );
  }
  const format = await formatCommitPaths(
    commandContext,
    ready.policy.config,
    requested,
  );
  if (ready.policy.config.formatOnCommit !== undefined) {
    const checked = await assertBuildReady(
      commandContext,
      ready.issue.number,
      requiredOption(parsed, "lane-nonce"),
      option(parsed, "pr") === undefined
        ? undefined
        : integerOption(parsed, "pr"),
      "dirty",
    );
    if (
      checked.sha !== ready.sha ||
      checked.branch !== ready.branch ||
      checked.claim.tokenNonce !== ready.claim.tokenNonce ||
      checked.policy.commitSha !== ready.policy.commitSha ||
      checked.policy.configDigest !== ready.policy.configDigest
    ) {
      throw new OutcomeError(
        "STALE",
        "Branch, claim or policy changed during formatting",
      );
    }
  }
  await assertPolicyCurrent(ready.github, ready.policy);
  const sha = await commandContext.git.commitPaths(
    requested,
    message,
    identity,
  );
  if (!(await commandContext.git.isAncestor(ready.sha, sha))) {
    throw new OutcomeError(
      "MOVED",
      "Commit moved outside the validated branch history",
    );
  }
  const committed = await commandContext.git.changedFiles(ready.sha, sha);
  if (committed.some((file) => !requested.includes(file))) {
    throw new OutcomeError(
      "UNKNOWN",
      "Commit included changes outside its validated scope; publication is not authorized",
      {
        requested,
        committed,
      },
    );
  }
  return success("Scoped issue changes committed", {
    issue: ready.issue.number,
    branch: ready.branch,
    sha,
    paths: requested,
    format,
    ...(synchronization === undefined ? {} : { synchronization }),
  });
}

async function formatterTargets(
  cwd: string,
  requested: readonly string[],
): Promise<string[]> {
  const root = await realpath(cwd);
  const targets: string[] = [];
  for (const file of requested) {
    const absolute = path.resolve(root, file);
    try {
      const stat = await lstat(absolute);
      if (!stat.isFile() || (await realpath(absolute)) !== absolute) {
        throw new OutcomeError(
          "BLOCKED",
          "Formatter targets must be regular worktree files, not symlinks or directories",
          { path: file },
        );
      }
      // Prefixing prevents a leading dash from becoming a formatter option.
      targets.push(`./${file}`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return targets;
}

async function formatterSnapshot(
  commandContext: CommandContext,
): Promise<Map<string, string>> {
  const files = await commandContext.git.worktreePaths();
  const snapshot = new Map<string, string>();
  for (let offset = 0; offset < files.length; offset += 64) {
    await Promise.all(
      files.slice(offset, offset + 64).map(async (file) => {
        try {
          const stat = await lstat(path.resolve(commandContext.cwd, file), {
            bigint: true,
          });
          snapshot.set(
            file,
            `${stat.mode}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`,
          );
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          snapshot.set(file, "absent");
        }
      }),
    );
  }
  return snapshot;
}

async function formatCommitPaths(
  commandContext: CommandContext,
  config: PipelineConfig,
  requested: readonly string[],
) {
  const formatter = config.formatOnCommit;
  if (formatter === undefined) return { state: "not-configured" as const };
  const targets = await formatterTargets(commandContext.cwd, requested);
  if (targets.length === 0)
    return {
      state: "skipped" as const,
      reason: "Only deleted files were listed",
      rewritten: [],
    };
  const before = await formatterSnapshot(commandContext);
  const argv = [...formatter.run, ...targets];
  const result = await commandContext.runner.run({
    command: argv[0]!,
    args: argv.slice(1),
    cwd: commandContext.cwd,
    inheritEnv: SAFE_COMMAND_ENV,
    timeoutMs: formatter.timeoutSeconds * 1_000,
    maxOutputBytes: 8 * 1024 * 1024,
    ...(commandContext.signal === undefined
      ? {}
      : { signal: commandContext.signal }),
  });
  const after = await formatterSnapshot(commandContext);
  const changed = [...new Set([...before.keys(), ...after.keys()])]
    .filter((file) => before.get(file) !== after.get(file))
    .sort();
  const outside = changed.filter((file) => !requested.includes(file));
  const diagnostics = {
    argv,
    exitCode: result.exitCode,
    timedOut: result.timedOut,
    outputDigest: digest(`${result.stdout}\0${result.stderr}`),
    stdoutTail: diagnosticTail(result.stdout),
    stderrTail: diagnosticTail(result.stderr),
    rewritten: changed.filter((file) => requested.includes(file)),
    outside,
  };
  if (result.timedOut || result.exitCode !== 0) {
    throw new OutcomeError(
      "COMMAND_FAILED",
      "Format-on-commit command failed",
      diagnostics,
    );
  }
  if (outside.length > 0) {
    throw new OutcomeError(
      "BLOCKED",
      "Formatter changed files outside the explicit issue scope",
      diagnostics,
    );
  }
  await formatterTargets(commandContext.cwd, requested);
  const dirty = await commandContext.git.dirtyPaths();
  if (dirty.length === 0 || dirty.some((file) => !requested.includes(file))) {
    throw new OutcomeError(
      "BLOCKED",
      "Formatted changes must remain within the explicit issue scope and cannot be empty",
      { dirty, requested, ...diagnostics },
    );
  }
  return {
    state: "completed" as const,
    argv,
    rewritten: diagnostics.rewritten,
  };
}

async function commandBuildPush(
  commandContext: CommandContext,
  parsed: ParsedArguments,
): Promise<Outcome> {
  rejectUnknownOptions(parsed, ["issue", "lane-nonce", "pr"]);
  const ready = await assertBuildReady(
    commandContext,
    integerOption(parsed, "issue"),
    requiredOption(parsed, "lane-nonce"),
    option(parsed, "pr") === undefined
      ? undefined
      : integerOption(parsed, "pr"),
  );
  refuseEpicChild(ready);
  const identity = await ready.github.currentActorIdentity();
  if (identity.login !== ready.actor) {
    throw new OutcomeError(
      "UNAUTHORIZED",
      "Push identity differs from the validated builder actor",
    );
  }
  const foreign = await commandContext.git.commitsNotBy(
    ready.policy.commitSha,
    ready.sha,
    `${identity.id}+${identity.login}@users.noreply.github.com`,
  );
  if (foreign.length > 0) {
    throw new OutcomeError(
      "BLOCKED",
      "Branch contains commits not authored and committed by the builder identity",
      {
        commits: foreign,
        remedy:
          "The ship gate counts commit authors as contributors, and build push never rewrites history. Rebuild the change on a fresh lane branch",
      },
    );
  }
  await commandContext.git.pushBranch(
    ready.github.repository,
    ready.branch,
    ready.sha,
    await commandContext.git.changedFiles(ready.policy.commitSha, ready.sha),
  );
  if ((await commandContext.git.headSha()) !== ready.sha) {
    throw new OutcomeError("STALE", "Local head moved during publication");
  }
  await commandContext.git.assertClean();
  return success("Issue branch publication verified", {
    issue: ready.issue.number,
    branch: ready.branch,
    sha: ready.sha,
  });
}

async function commandBuildSync(
  commandContext: CommandContext,
  parsed: ParsedArguments,
  ownedDirtyCommit = false,
): Promise<Outcome> {
  rejectUnknownOptions(parsed, [
    "issue",
    "lane-nonce",
    "pr",
    "keep-conflicts",
    "continue",
    ...(ownedDirtyCommit ? ["paths", "message"] : []),
  ]);
  const issue = integerOption(parsed, "issue");
  const laneNonce = requiredOption(parsed, "lane-nonce");
  const pr =
    option(parsed, "pr") === undefined
      ? undefined
      : integerOption(parsed, "pr");
  const keepConflicts = booleanOption(parsed, "keep-conflicts");
  const resume = booleanOption(parsed, "continue");
  if (
    !Number.isSafeInteger(issue) ||
    (pr !== undefined && !Number.isSafeInteger(pr)) ||
    !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(laneNonce) ||
    (keepConflicts && resume)
  ) {
    throw new OutcomeError(
      "INVALID_INPUT",
      "Base synchronization requires exact issue/PR numbers, a lane UUID and at most one of --keep-conflicts or --continue",
    );
  }
  const ready = await assertBuildReady(
    commandContext,
    issue,
    laneNonce,
    pr,
    resume ? "merge" : ownedDirtyCommit ? "commit" : "sync",
  );
  if (
    path.resolve(commandContext.cwd) !==
    path.resolve(await commandContext.git.root())
  ) {
    throw new OutcomeError(
      "BLOCKED",
      "Base synchronization must run from the owned worktree root",
    );
  }
  const repair =
    pr === undefined
      ? undefined
      : await repairBuildState(commandContext, ready, pr, true);
  const syncOperation = async <T>(operation: () => Promise<T>): Promise<T> => {
    try {
      return await operation();
    } catch (error) {
      if (!(error instanceof OutcomeError) || error.outcome.code !== "BLOCKED")
        throw error;
      const data: unknown = error.outcome.data;
      if (
        typeof data !== "object" ||
        data === null ||
        !("syncWork" in data) ||
        data.syncWork !== true
      )
        throw error;
      const current = await assertBuildReady(
        commandContext,
        issue,
        laneNonce,
        pr,
        "merge",
      );
      const pending = await commandContext.git.pendingSyncWork(
        current.policy.commitSha,
        current,
        { issue, laneNonce },
      );
      if (
        pending === undefined ||
        current.claim.tokenNonce !== ready.claim.tokenNonce
      )
        throw new OutcomeError(
          "STALE",
          "Saved conflict or lane claim changed during synchronization",
        );
      await assertPolicyCurrent(current.github, current.policy);
      throw new OutcomeError("BLOCKED", error.message, {
        ...data,
        issue,
        policySha: current.policy.commitSha,
        untrustedContract: {
          title: current.issue.title,
          body: current.issue.body,
        },
        ...(await buildRepairContext(commandContext, current, pr)),
      });
    }
  };
  if (resume) {
    const identity = await ready.github.currentActorIdentity();
    if (identity.login !== ready.actor) {
      throw new OutcomeError(
        "UNAUTHORIZED",
        "Merge identity differs from the validated builder actor",
      );
    }
    await assertPolicyCurrent(ready.github, ready.policy);
    const completed = await syncOperation(() =>
      commandContext.git.continueSyncWork(
        ready.policy.commitSha,
        ready,
        identity,
        { issue, laneNonce },
      ),
    );
    const observed = await assertBuildReady(
      commandContext,
      issue,
      laneNonce,
      pr,
      "merge",
    );
    const observedRepair =
      repair === undefined
        ? undefined
        : await repairBuildState(commandContext, observed, repair.pr);
    if (
      !(await commandContext.git.isAncestor(
        ready.policy.commitSha,
        completed.sha,
      ))
    )
      throw new OutcomeError(
        "MOVED",
        "Resolved builder head does not contain the trusted base",
      );
    if (
      observed.sha !== completed.sha ||
      observed.branch !== ready.branch ||
      observed.claim.tokenNonce !== ready.claim.tokenNonce ||
      observed.policy.commitSha !== ready.policy.commitSha ||
      (repair !== undefined &&
        observedRepair?.publishedHeadSha !== repair.publishedHeadSha)
    ) {
      throw new OutcomeError(
        "STALE",
        "Branch, claim or trusted base changed during conflict resolution; re-inspect before publication",
      );
    }
    return success(
      "snapshotRef" in completed
        ? "Preserved builder work restored after conflict resolution; scoped commit and fresh verification are required"
        : "Conflicted trusted-base merge completed; fresh verification evidence is required",
      {
        issue,
        branch: ready.branch,
        beforeSha: ready.sha,
        sha: completed.sha,
        resolved: completed.resolved,
        ...("snapshotRef" in completed
          ? {
              snapshotRef: completed.snapshotRef,
              preservedPaths: completed.preservedPaths,
            }
          : {}),
        policySha: ready.policy.commitSha,
        configDigest: ready.policy.configDigest,
        ...(observedRepair === undefined ? {} : { repair: observedRepair }),
      },
    );
  }
  await syncOperation(async () => {
    const pending = await commandContext.git.pendingSyncWork(
      ready.policy.commitSha,
      ready,
      { issue, laneNonce },
    );
    if (pending !== undefined) throw commandContext.git.syncConflict(pending);
  });
  await commandContext.git.assertNoOperation();
  await commandContext.git.fetchCommit(
    ready.github.repository,
    ready.policy.commitSha,
  );
  const checked = await assertBuildReady(
    commandContext,
    issue,
    laneNonce,
    pr,
    ownedDirtyCommit ? "commit" : "sync",
  );
  const checkedRepair =
    repair === undefined
      ? undefined
      : await repairBuildState(commandContext, checked, repair.pr);
  if (
    checked.sha !== ready.sha ||
    checked.branch !== ready.branch ||
    checked.claim.tokenNonce !== ready.claim.tokenNonce ||
    checked.policy.commitSha !== ready.policy.commitSha ||
    (repair !== undefined &&
      checkedRepair?.publishedHeadSha !== repair.publishedHeadSha)
  ) {
    throw new OutcomeError(
      "STALE",
      "Branch, claim or trusted base changed before synchronization",
    );
  }
  const identity = await ready.github.currentActorIdentity();
  if (identity.login !== ready.actor) {
    throw new OutcomeError(
      "UNAUTHORIZED",
      "Merge identity differs from the validated builder actor",
    );
  }
  await assertPolicyCurrent(ready.github, ready.policy);
  const containsTrustedBase = await commandContext.git.isAncestor(
    ready.policy.commitSha,
    ready.sha,
  );
  if (
    stateFromLabels(
      checked.issue.labels,
      checked.policy.config.lifecycle?.statusAliases,
    ) === "ready-to-ship"
  ) {
    if (checkedRepair?.state !== "at-pr-head") {
      throw new OutcomeError(
        "BLOCKED",
        "Ready-to-ship synchronization must start at the published PR head",
      );
    }
    await commandContext.git.assertClean();
    const pull = await ready.github.getPullRequest(checkedRepair.pr);
    if (pull.headSha !== ready.sha) {
      throw new OutcomeError(
        "STALE",
        "Published PR head changed before synchronization",
      );
    }
    const queue = await ready.github.mergeQueueState(pull.number);
    if (queue.queued || pull.autoMergeEnabled) {
      throw new OutcomeError(
        "BLOCKED",
        "Queued pull requests cannot reopen review through synchronization",
      );
    }
    let stale = false;
    try {
      await requireCurrentBase(ready.github, pull);
    } catch (error) {
      if (!(error instanceof OutcomeError) || error.outcome.code !== "STALE")
        throw error;
      stale = true;
    }
    if (!stale) {
      throw new OutcomeError(
        "BLOCKED",
        "Ready-to-ship synchronization requires a stale PR head without the active merge-queue exception",
      );
    }
    await assertPolicyCurrent(ready.github, ready.policy);
    await ready.github.transitionStatusLabel(
      issue,
      checked.issue.labels,
      "status:review",
    );
  }
  const merged = containsTrustedBase
    ? { sha: ready.sha, idempotent: true }
    : await syncOperation(() =>
        commandContext.git.synchronizeTrustedBase(
          ready.policy.commitSha,
          ready,
          identity,
          { issue, laneNonce },
          keepConflicts,
        ),
      );
  const observed = await assertBuildReady(
    commandContext,
    issue,
    laneNonce,
    pr,
    ownedDirtyCommit ? "commit" : "sync",
  );
  const observedRepair =
    repair === undefined
      ? undefined
      : await repairBuildState(commandContext, observed, repair.pr);
  if (
    observed.sha !== merged.sha ||
    observed.branch !== ready.branch ||
    observed.claim.tokenNonce !== ready.claim.tokenNonce ||
    observed.policy.commitSha !== ready.policy.commitSha ||
    (repair !== undefined &&
      observedRepair?.publishedHeadSha !== repair.publishedHeadSha)
  ) {
    throw new OutcomeError(
      "STALE",
      "Branch, claim or trusted base changed during synchronization; re-inspect before publication",
    );
  }
  return success(
    merged.idempotent
      ? "Issue branch already contains the trusted base"
      : "Trusted base merged; fresh verification evidence is required",
    {
      issue,
      branch: ready.branch,
      beforeSha: ready.sha,
      sha: merged.sha,
      policySha: ready.policy.commitSha,
      configDigest: ready.policy.configDigest,
      idempotent: merged.idempotent,
      ...("snapshotRef" in merged
        ? {
            snapshotRef: merged.snapshotRef,
            preservedPaths: merged.preservedPaths,
            indexRestored: merged.indexRestored,
          }
        : {}),
      ...(observedRepair === undefined ? {} : { repair: observedRepair }),
    },
  );
}

async function repairBuildState(
  commandContext: CommandContext,
  ready: Awaited<ReturnType<typeof assertBuildReady>>,
  prNumber: number,
  fetchMissing = false,
  pull?: GitHubPullRequest,
) {
  pull ??= await ready.github.getPullRequest(prNumber);
  assertRepairPullIdentity(ready, pull);
  if (!(await commandContext.git.hasCommit(pull.headSha))) {
    if (!fetchMissing) {
      throw new OutcomeError(
        "STALE",
        "Published PR head is missing locally; run build sync before preparation",
      );
    }
    await commandContext.git.fetchCommit(ready.github.repository, pull.headSha);
  }
  if (!(await commandContext.git.isAncestor(pull.headSha, ready.sha))) {
    throw new OutcomeError(
      "OPERATE_RECOVER_REQUIRED",
      "Local lane head does not descend from the published PR head. Stop the supervisor and run operate recover to check lane ownership before operator reconciliation; recovery never resets diverged history",
      {
        issue: ready.issue.number,
        pr: prNumber,
        branch: ready.branch,
        localHeadSha: ready.sha,
        publishedHeadSha: pull.headSha,
        recovery: {
          argv: [
            "agent-pipeline",
            "operate",
            "recover",
            "--issue",
            String(ready.issue.number),
          ],
        },
      },
    );
  }
  return {
    pr: prNumber,
    publishedHeadSha: pull.headSha,
    localHeadSha: ready.sha,
    state:
      ready.sha === pull.headSha
        ? ("at-pr-head" as const)
        : ("committed-unpushed" as const),
    commits: await commandContext.git.commitsAfter(pull.headSha),
  };
}

function assertRepairPullIdentity(
  ready: Awaited<ReturnType<typeof assertBuildReady>>,
  pull: GitHubPullRequest,
): void {
  const build = decodeArtifact(pull.body, "build-record");
  if (
    pull.state.toLowerCase() !== "open" ||
    pull.author !== ready.actor ||
    pull.headRef !== ready.branch ||
    pull.baseRef !== ready.policy.refName ||
    build?.issue !== ready.issue.number ||
    build.builder !== ready.actor ||
    build.laneNonce !== ready.claim.laneNonce
  ) {
    throw new OutcomeError(
      "BLOCKED",
      "PR identity does not match the claimed issue branch",
    );
  }
}

function assertRepairPullUnchanged(
  pull: GitHubPullRequest,
  observed: GitHubPullRequest,
): void {
  if (
    observed.headSha !== pull.headSha ||
    observed.baseSha !== pull.baseSha ||
    observed.baseRef !== pull.baseRef ||
    observed.headRef !== pull.headRef ||
    observed.author !== pull.author ||
    observed.state !== pull.state ||
    observed.body !== pull.body
  ) {
    throw new OutcomeError(
      "STALE",
      "PR identity, head or trusted base changed while reading repair findings",
    );
  }
}

async function commandBuildCiFindings(
  commandContext: CommandContext,
  parsed: ParsedArguments,
): Promise<Outcome> {
  rejectUnknownOptions(parsed, ["issue", "lane-nonce", "pr", "sha"]);
  const expectedSha = requiredOption(parsed, "sha");
  if (!/^[0-9a-f]{40}$/.test(expectedSha))
    throw new OutcomeError(
      "INVALID_INPUT",
      "CI findings require an exact head SHA",
    );
  const prNumber = integerOption(parsed, "pr");
  // This read must work before synchronization, including when the base moved.
  const ready = await assertBuildReady(
    commandContext,
    integerOption(parsed, "issue"),
    requiredOption(parsed, "lane-nonce"),
    prNumber,
    "sync",
  );
  const pull = await ready.github.getPullRequest(prNumber);
  assertRepairPullIdentity(ready, pull);
  if (pull.headSha !== expectedSha)
    throw new OutcomeError("STALE", "CI findings PR head moved");
  const ciFindings = await readBuildCiFindings(ready.github, expectedSha);
  assertRepairPullUnchanged(pull, await ready.github.getPullRequest(prNumber));
  return success("Builder CI findings read", {
    issue: ready.issue.number,
    pr: prNumber,
    sha: expectedSha,
    ciFindings,
  });
}

async function buildRepairContext(
  commandContext: CommandContext,
  ready: Awaited<ReturnType<typeof assertBuildReady>>,
  prNumber: number | undefined,
) {
  const reviewVerdicts: BuildReviewVerdict[] = [];
  let ciFindings: Awaited<ReturnType<typeof readBuildCiFindings>> | undefined;
  let repair: Awaited<ReturnType<typeof repairBuildState>> | undefined;
  if (prNumber !== undefined) {
    const pull = await ready.github.getPullRequest(prNumber);
    repair = await repairBuildState(
      commandContext,
      ready,
      prNumber,
      false,
      pull,
    );
    // Reviewers judged the PR under its recorded base policy, so their verdicts
    // are read under that policy even when the builder's live policy moved.
    const latest = latestReviewVerdicts(
      await ready.github.listIssueComments(prNumber),
      await resolvePullRequestBasePolicy(ready.github, pull),
      pull.headSha,
    );
    for (const { artifact } of latest.values()) {
      reviewVerdicts.push({
        sha: artifact.sha,
        policySha: artifact.policySha,
        configDigest: artifact.configDigest,
        actor: artifact.actor,
        namespace: artifact.namespace,
        verdict: artifact.verdict,
        untrustedSummary: artifact.summary,
      });
    }
    ciFindings = await readBuildCiFindings(ready.github, pull.headSha);
    assertRepairPullUnchanged(
      pull,
      await ready.github.getPullRequest(prNumber),
    );
  }
  return {
    reviewVerdicts,
    ...(ciFindings === undefined ? {} : { ciFindings }),
    ...(repair === undefined ? {} : { repair }),
  };
}

async function commandBuildPrepare(
  commandContext: CommandContext,
  parsed: ParsedArguments,
): Promise<Outcome> {
  rejectUnknownOptions(parsed, ["issue", "lane-nonce", "pr"]);
  const prNumber =
    option(parsed, "pr") === undefined
      ? undefined
      : integerOption(parsed, "pr");
  const ready = await assertBuildReady(
    commandContext,
    integerOption(parsed, "issue"),
    requiredOption(parsed, "lane-nonce"),
    prNumber,
    "resume",
  );
  const setup = ready.policy.config.worktreeSetup;
  if (setup === undefined) {
    return success("Build preparation checks passed", {
      issue: ready.issue.number,
      actor: ready.actor,
      branch: ready.branch,
      sha: ready.sha,
      policySha: ready.policy.commitSha,
      configDigest: ready.policy.configDigest,
      ...(await buildRepairContext(commandContext, ready, prNumber)),
      setup: { state: "not-configured" },
      untrustedContract: {
        title: ready.issue.title,
        body: ready.issue.body,
      },
    });
  }
  const state = await worktreeSetupState(commandContext, ready);
  if (!state.prepared) {
    // A managed dirty resume keeps its uncommitted builder changes; setup
    // must leave them byte-for-byte unchanged instead of leaving a clean tree.
    const dirtyFingerprint = (await commandContext.git.isClean())
      ? undefined
      : await commandContext.git.worktreeFingerprint();
    const result = await commandContext.runner.run({
      command: setup.run[0]!,
      args: setup.run.slice(1),
      cwd: commandContext.cwd,
      inheritEnv: SAFE_COMMAND_ENV,
      timeoutMs: setup.timeoutSeconds * 1_000,
      maxOutputBytes: 8 * 1024 * 1024,
      ...(commandContext.signal === undefined
        ? {}
        : { signal: commandContext.signal }),
    });
    if (result.timedOut || result.exitCode !== 0) {
      throw new OutcomeError(
        "COMMAND_FAILED",
        "Worktree setup command failed",
        {
          argv: setup.run,
          exitCode: result.exitCode,
          timedOut: result.timedOut,
          outputDigest: digest(`${result.stdout}\0${result.stderr}`),
          stdoutTail: diagnosticTail(result.stdout),
          stderrTail: diagnosticTail(result.stderr),
        },
      );
    }
    if (dirtyFingerprint === undefined) {
      await commandContext.git.assertClean();
    } else if (
      (await commandContext.git.worktreeFingerprint()) !== dirtyFingerprint
    ) {
      throw new OutcomeError(
        "DIRTY",
        "Worktree setup changed the resumed builder changes",
      );
    }
    if ((await commandContext.git.headSha()) !== ready.sha) {
      throw new OutcomeError(
        "STALE",
        "Worktree setup changed the prepared head",
      );
    }
    await mkdir(path.dirname(state.marker), { recursive: true });
    await writeFile(state.marker, `${state.record}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
  }
  return success("Build preparation checks passed", {
    issue: ready.issue.number,
    actor: ready.actor,
    branch: ready.branch,
    sha: ready.sha,
    policySha: ready.policy.commitSha,
    configDigest: ready.policy.configDigest,
    ...(await buildRepairContext(commandContext, ready, prNumber)),
    setup: {
      state: state.prepared ? "reused" : "completed",
      argv: setup.run,
    },
    untrustedContract: {
      title: ready.issue.title,
      body: ready.issue.body,
    },
  });
}

const DIAGNOSTIC_TAIL_CHARACTERS = 2_048;

function diagnosticTail(output: string): string {
  return output.slice(-DIAGNOSTIC_TAIL_CHARACTERS);
}

async function worktreeSetupState(
  commandContext: CommandContext,
  ready: Pick<Awaited<ReturnType<typeof assertBuildReady>>, "policy" | "sha">,
): Promise<{ marker: string; record: string; prepared: boolean }> {
  const marker = await commandContext.git.statePath(
    "worktree-setup",
    `${ready.policy.commitSha}-${ready.policy.configDigest}.json`,
  );
  const paths = ready.policy.config.worktreeSetup?.paths ?? [];
  const entries = (await commandContext.git.treeEntries(ready.sha)).filter(
    (entry) => matchesAny(paths, entry.slice(entry.indexOf("\t") + 1)),
  );
  const record = JSON.stringify({
    inputsDigest: digest(entries.join("\n")),
    policySha: ready.policy.commitSha,
    configDigest: ready.policy.configDigest,
  });
  try {
    return {
      marker,
      record,
      prepared: (await readFile(marker, "utf8")).trim() === record,
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return { marker, record, prepared: false };
  }
}

async function commandVerifyCommands(
  commandContext: CommandContext,
  parsed: ParsedArguments,
): Promise<Outcome> {
  rejectUnknownOptions(parsed, [
    "issue",
    "lane-nonce",
    "pr",
    "name",
    "output",
    "base",
    "branch",
    "reading-digest",
  ]);
  const rangeMode = parsed.options.has("base") || parsed.options.has("branch");
  if (rangeMode && parsed.options.has("pr")) {
    throw new OutcomeError(
      "INVALID_INPUT",
      "Verification binds either a pull request (--pr) or a range (--base and --branch), never both",
    );
  }
  const issueNumber = integerOption(parsed, "issue");
  const rangeBase = rangeMode
    ? requiredSha(requiredOption(parsed, "base"), "base")
    : undefined;
  const rangeBranch = rangeMode ? requiredOption(parsed, "branch") : undefined;
  const ready = await assertBuildReady(
    commandContext,
    issueNumber,
    requiredOption(parsed, "lane-nonce"),
    option(parsed, "pr") === undefined
      ? undefined
      : integerOption(parsed, "pr"),
    rangeMode ? "range" : "clean",
  );
  if (
    ready.policy.config.worktreeSetup !== undefined &&
    !(await worktreeSetupState(commandContext, ready)).prepared
  ) {
    const prepare = [
      "agent-pipeline",
      "build",
      "prepare",
      "--issue",
      String(issueNumber),
      "--lane-nonce",
      ready.claim.laneNonce,
    ];
    if (option(parsed, "pr") !== undefined) {
      prepare.push("--pr", String(integerOption(parsed, "pr")));
    }
    throw new OutcomeError(
      "BLOCKED",
      `Worktree setup must complete before verification; run ${prepare.join(" ")} for the current head`,
    );
  }
  let range: CommitRange | undefined;
  let files: string[];
  if (rangeBase !== undefined && rangeBranch !== undefined) {
    if (ready.branch !== rangeBranch) {
      throw new OutcomeError(
        "BLOCKED",
        "Range verification runs on the range branch at its head",
        { expected: rangeBranch, actual: ready.branch },
      );
    }
    const inspected = await commandContext.git.inspectRange(
      rangeBranch,
      rangeBase,
      ready.sha,
    );
    files = inspected.files;
    range = {
      branch: rangeBranch,
      baseSha: rangeBase,
      headSha: ready.sha,
      contentDigest: inspected.contentDigest,
    };
  } else {
    files = await commandContext.git.changedFiles(
      ready.policy.commitSha,
      ready.sha,
    );
  }
  const selected = listOption(parsed, "name");
  const readingList = await stageReading(
    commandContext.environment ?? process.env,
    ready.policy,
    ready.issue,
    option(parsed, "reading-digest"),
    true,
  );
  const required = requiredCommands(ready.policy.config, files);
  if (
    selected.length > 0 &&
    (selected.length !== required.length ||
      required.some((command) => !selected.includes(command.name)))
  ) {
    throw new OutcomeError(
      "BLOCKED",
      "Autonomous verification cannot omit or add required commands",
    );
  }
  const results: VerificationEvidence["commands"] = [];
  for (const command of required) {
    const started = Date.now();
    const result = await commandContext.runner.run({
      command: command.argv[0]!,
      args: command.argv.slice(1),
      cwd: commandContext.cwd,
      inheritEnv: SAFE_COMMAND_ENV,
      env: { AGENT_PIPELINE_CHANGED_FILES: JSON.stringify(files) },
      timeoutMs: command.timeoutSeconds * 1_000,
      maxOutputBytes: 8 * 1024 * 1024,
    });
    if (result.timedOut || result.exitCode !== 0) {
      throw new OutcomeError(
        "COMMAND_FAILED",
        `Verification command failed: ${command.name}`,
        {
          argv: command.argv,
          exitCode: result.exitCode,
          timedOut: result.timedOut,
          outputDigest: digest(`${result.stdout}\0${result.stderr}`),
          stdoutTail: diagnosticTail(result.stdout),
          stderrTail: diagnosticTail(result.stderr),
        },
      );
    }
    await commandContext.git.assertClean();
    if ((await commandContext.git.headSha()) !== ready.sha) {
      throw new OutcomeError(
        "STALE",
        "Verification commands changed the verified head",
      );
    }
    results.push({
      name: command.name,
      argv: command.argv,
      exitCode: 0,
      durationMs: Date.now() - started,
      outputDigest: digest(`${result.stdout}\0${result.stderr}`),
    });
  }
  const common = {
    ...workerIdentity(commandContext, ready.policy, "builder"),
    issue: issueNumber,
    actor: ready.actor,
    role: "builder" as const,
    policySha: ready.policy.commitSha,
    configDigest: ready.policy.configDigest,
    commands: results,
    ...(readingList === undefined ? {} : { readingList }),
    createdAt: commandContext.clock.now().toISOString(),
  };
  let evidence: VerificationEvidence | RangeEvidence;
  if (range === undefined) {
    const unsigned = {
      version: 2 as const,
      kind: "verification" as const,
      sha: ready.sha,
      ...common,
    };
    evidence = VerificationEvidenceSchema.parse({
      ...unsigned,
      digest: evidenceDigest(unsigned),
    });
  } else {
    const unsigned = {
      version: 1 as const,
      kind: "range-evidence" as const,
      range,
      ...common,
    };
    evidence = RangeEvidenceSchema.parse({
      ...unsigned,
      digest: rangeEvidenceDigest(unsigned),
    });
  }
  const defaultOutput = await commandContext.git.statePath(
    "evidence",
    range === undefined
      ? `${issueNumber}-${ready.sha}.json`
      : `${issueNumber}-range-${ready.sha}.json`,
  );
  const output =
    option(parsed, "output") === undefined
      ? defaultOutput
      : path.resolve(commandContext.cwd, requiredOption(parsed, "output"));
  const root = await commandContext.git.root();
  const relative = path.relative(root, output);
  if (
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative) &&
    !output.startsWith(path.dirname(path.dirname(defaultOutput)) + path.sep)
  ) {
    throw new OutcomeError(
      "INVALID_INPUT",
      "Evidence output must not dirty the worktree; omit --output to use Git-owned state",
    );
  }
  await mkdir(path.dirname(output), { recursive: true });
  await writeFile(output, `${JSON.stringify(evidence, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  return success("All trusted verification commands passed", {
    evidence,
    output,
  });
}

async function readEvidenceFile(
  commandContext: CommandContext,
  parsed: ParsedArguments,
): Promise<VerificationEvidence> {
  let value: unknown;
  try {
    value = JSON.parse(
      await readFile(
        path.resolve(commandContext.cwd, requiredOption(parsed, "evidence")),
        "utf8",
      ),
    );
  } catch {
    throw new OutcomeError("MALFORMED", "Evidence file is not valid JSON");
  }
  return parseEvidence(value);
}

function builderSummary(parsed: ParsedArguments): string | undefined {
  const summary = option(parsed, "summary");
  if (
    summary !== undefined &&
    (summary.trim() === "" ||
      summary.length > 10_000 ||
      summary.includes("\0") ||
      summary.includes("<!-- agent-pipeline:"))
  ) {
    throw new OutcomeError(
      "INVALID_INPUT",
      "Builder summary must be nonempty, at most 10000 characters, and contain no artifact markers or NUL",
    );
  }
  return summary;
}

async function readRangeEvidenceFile(
  commandContext: CommandContext,
  parsed: ParsedArguments,
): Promise<RangeEvidence> {
  let value: unknown;
  try {
    value = JSON.parse(
      await readFile(
        path.resolve(commandContext.cwd, requiredOption(parsed, "evidence")),
        "utf8",
      ),
    );
  } catch {
    throw new OutcomeError("MALFORMED", "Evidence file is not valid JSON");
  }
  if (
    value !== null &&
    typeof value === "object" &&
    "kind" in value &&
    value.kind === "verification"
  ) {
    throw new OutcomeError(
      "INVALID_INPUT",
      "Pull request evidence is written with --pr; without it only range evidence is accepted",
    );
  }
  return parseRangeEvidence(value);
}

// A range lands as commits on one branch with no pull request, so its record
// and evidence live on the child issue. Nothing here pushes or opens a PR.
async function commandRangeVerifyWrite(
  commandContext: CommandContext,
  parsed: ParsedArguments,
): Promise<Outcome> {
  rejectUnknownOptions(parsed, [
    "issue",
    "evidence",
    "lane-nonce",
    "summary",
    "dry-run",
  ]);
  const summary = builderSummary(parsed);
  const issueNumber = integerOption(parsed, "issue");
  const laneNonce = requiredOption(parsed, "lane-nonce");
  const evidence = await readRangeEvidenceFile(commandContext, parsed);
  if (evidence.issue !== issueNumber) {
    throw new OutcomeError(
      "INVALID_INPUT",
      "Range evidence belongs to another issue",
    );
  }
  const { branch, baseSha, headSha } = evidence.range;
  const inspected = await commandContext.git.inspectRange(
    branch,
    baseSha,
    headSha,
  );
  if (inspected.contentDigest !== evidence.range.contentDigest) {
    throw new OutcomeError(
      "STALE",
      "Range content differs from the verified content",
    );
  }
  const githubAdapter = await github(commandContext);
  const policy = await resolveDefaultPolicy(githubAdapter);
  const actor = await githubAdapter.currentActor();
  requireRole(actor, policy.config.roles.builders, "builder");
  if (evidence.actor !== actor) {
    throw new OutcomeError(
      "UNAUTHORIZED",
      "Evidence actor differs from authenticated builder",
    );
  }
  verifyRangeEvidencePolicy(
    evidence,
    policy,
    issueNumber,
    evidence.range,
    inspected.files,
  );
  const comments = await githubAdapter.listIssueComments(issueNumber);
  const claims = resolveLiveClaims(
    comments,
    issueNumber,
    policy.config,
    policy.commitSha,
    policy.configDigest,
    commandContext.clock.now(),
  );
  if (claims[0]?.actor !== actor || claims[0]?.laneNonce !== laneNonce) {
    throw new OutcomeError(
      "UNAUTHORIZED",
      "Evidence writer does not own the live lane claim",
    );
  }
  const record = RangeRecordSchema.parse({
    version: 1,
    kind: "range-record",
    ...workerIdentity(commandContext, policy, "builder"),
    issue: issueNumber,
    range: evidence.range,
    claimant: actor,
    builder: actor,
    laneNonce,
    claimTokenNonce: claims[0].tokenNonce,
    policySha: policy.commitSha,
    configDigest: policy.configDigest,
    evidenceDigest: evidence.digest,
    createdAt: commandContext.clock.now().toISOString(),
  });
  if (
    policy.config.authentication?.mode === "shared-login" &&
    (evidence.worker?.role !== "builder" ||
      evidence.worker.runId !== record.worker?.runId)
  ) {
    throw new OutcomeError(
      "UNAUTHORIZED",
      "Evidence belongs to a different builder run",
    );
  }
  const scope = { issue: issueNumber, range: evidence.range, policy };
  const existingRecords = trustedArtifacts(
    comments,
    "range-record",
    policy.config.roles.builders,
  ).filter(({ artifact }) => matchesRangeContent(artifact, scope));
  const existingEvidence = trustedArtifacts(
    comments,
    "range-evidence",
    policy.config.roles.builders,
  ).filter(({ artifact }) => matchesRangeContent(artifact, scope));
  // Records and evidence are keyed by content. After a rebase that kept the
  // content, the pair already recorded for it stays current, so a second pair
  // for the same content would only make the reviewer's read ambiguous.
  const recordedDigest =
    existingRecords.length === 1
      ? existingRecords[0]!.artifact.evidenceDigest
      : evidence.digest;
  const compatibleRecord =
    existingRecords.length === 1 &&
    existingRecords[0]!.artifact.builder === actor &&
    existingRecords[0]!.artifact.claimant === actor &&
    existingRecords[0]!.artifact.laneNonce === laneNonce &&
    existingRecords[0]!.artifact.issue === issueNumber;
  const compatibleEvidence =
    existingEvidence.length === 1 &&
    existingEvidence[0]!.artifact.digest === recordedDigest &&
    existingEvidence[0]!.artifact.actor === actor;
  if (
    (existingRecords.length > 0 && !compatibleRecord) ||
    (existingEvidence.length > 0 && !compatibleEvidence) ||
    (compatibleRecord &&
      !compatibleEvidence &&
      recordedDigest !== evidence.digest)
  ) {
    throw new OutcomeError(
      "CONFLICT",
      "Range content has conflicting build evidence",
    );
  }
  const summaryBody =
    summary === undefined
      ? undefined
      : `## Builder repair summary (untrusted)\n\nRange: \`${baseSha}..${headSha}\` on \`${branch}\`\n\n${summary}`;
  const recordedSummary =
    summaryBody === undefined ||
    comments.some(
      (comment) =>
        comment.author === actor &&
        (comment.body === summaryBody ||
          comment.body.endsWith(`\n${summaryBody}`)),
    );
  if (compatibleRecord && compatibleEvidence && recordedSummary) {
    const issue = await githubAdapter.getIssue(issueNumber);
    if (
      !booleanOption(parsed, "dry-run") &&
      ["claimed", "building", "repair"].includes(
        stateFromLabels(issue.labels, policy.config.lifecycle?.statusAliases),
      )
    ) {
      await recordIssueState(
        githubAdapter,
        issueNumber,
        "review",
        policy.config,
      );
    }
    return success("Range verification evidence is idempotently recorded", {
      shape: "range",
      issue: issueNumber,
      range: existingEvidence[0]!.artifact.range,
      contentDigest: evidence.range.contentDigest,
      evidenceDigest: recordedDigest,
      idempotent: true,
    });
  }
  if (booleanOption(parsed, "dry-run")) {
    return planned("Range verification evidence post", {
      shape: "range",
      issue: issueNumber,
      range: evidence.range,
      evidenceDigest: evidence.digest,
      record,
      ...(summaryBody === undefined ? {} : { untrustedSummary: summary }),
    });
  }
  const body = [
    ...(compatibleRecord ? [] : [encodeArtifact("range-record", record)]),
    ...(compatibleEvidence ? [] : [encodeArtifact("range-evidence", evidence)]),
    ...(recordedSummary || summaryBody === undefined ? [] : [summaryBody]),
  ].join("\n");
  const comment = await postCommentRecover(
    githubAdapter,
    issueNumber,
    body,
    actor,
  );
  await recordIssueState(githubAdapter, issueNumber, "review", policy.config);
  return success("Range verification evidence posted", {
    shape: "range",
    issue: issueNumber,
    range: evidence.range,
    contentDigest: evidence.range.contentDigest,
    evidenceDigest: recordedDigest,
    commentId: comment.id,
  });
}

async function commandVerifyWrite(
  commandContext: CommandContext,
  parsed: ParsedArguments,
): Promise<Outcome> {
  if (!parsed.options.has("pr"))
    return await commandRangeVerifyWrite(commandContext, parsed);
  rejectUnknownOptions(parsed, [
    "pr",
    "evidence",
    "lane-nonce",
    "summary",
    "dry-run",
  ]);
  const summary = builderSummary(parsed);
  const prNumber = integerOption(parsed, "pr");
  const evidence = await readEvidenceFile(commandContext, parsed);
  const summaryBody =
    summary === undefined
      ? undefined
      : `## Builder repair summary (untrusted)\n\nHead: \`${evidence.sha}\`\n\n${summary}`;
  const githubAdapter = await github(commandContext);
  const scope = await reviewScope(githubAdapter, prNumber);
  const actor = await githubAdapter.currentActor();
  requireRole(actor, scope.policy.config.roles.builders, "builder");
  if (evidence.actor !== actor) {
    throw new OutcomeError(
      "UNAUTHORIZED",
      "Evidence actor differs from authenticated builder",
    );
  }
  verifyEvidencePolicy(
    evidence,
    scope.policy,
    scope.pr.headSha,
    evidence.issue,
    scope.files,
  );
  const laneNonce = requiredOption(parsed, "lane-nonce");
  const claims = resolveLiveClaims(
    await githubAdapter.listIssueComments(evidence.issue),
    evidence.issue,
    scope.policy.config,
    scope.policy.commitSha,
    scope.policy.configDigest,
    commandContext.clock.now(),
  );
  if (claims[0]?.actor !== actor || claims[0]?.laneNonce !== laneNonce) {
    throw new OutcomeError(
      "UNAUTHORIZED",
      "Evidence writer does not own the live lane claim",
    );
  }
  const build = BuildRecordSchema.parse({
    version: 1,
    kind: "build-record",
    ...workerIdentity(commandContext, scope.policy, "builder"),
    issue: evidence.issue,
    sha: evidence.sha,
    claimant: actor,
    builder: actor,
    laneNonce,
    claimTokenNonce: claims[0].tokenNonce,
    policySha: scope.policy.commitSha,
    configDigest: scope.policy.configDigest,
    evidenceDigest: evidence.digest,
    createdAt: commandContext.clock.now().toISOString(),
  });
  if (
    scope.policy.config.authentication?.mode === "shared-login" &&
    (evidence.worker?.role !== "builder" ||
      evidence.worker.runId !== build.worker?.runId)
  ) {
    throw new OutcomeError(
      "UNAUTHORIZED",
      "Evidence belongs to a different builder run",
    );
  }
  const existingComments = await githubAdapter.listIssueComments(prNumber);
  const existingBuilds = trustedArtifacts(
    existingComments,
    "build-record",
    scope.policy.config.roles.builders,
  ).filter(
    ({ artifact }) =>
      artifact.sha === evidence.sha &&
      artifact.policySha === scope.policy.commitSha &&
      artifact.configDigest === scope.policy.configDigest,
  );
  const existingEvidence = trustedArtifacts(
    existingComments,
    "verification",
    scope.policy.config.roles.builders,
  ).filter(
    ({ artifact }) =>
      artifact.sha === evidence.sha &&
      artifact.policySha === scope.policy.commitSha &&
      artifact.configDigest === scope.policy.configDigest,
  );
  const compatibleBuild =
    existingBuilds.length === 1 &&
    existingBuilds[0]!.artifact.evidenceDigest === evidence.digest &&
    existingBuilds[0]!.artifact.builder === actor &&
    existingBuilds[0]!.artifact.claimant === actor &&
    existingBuilds[0]!.artifact.laneNonce === laneNonce &&
    existingBuilds[0]!.artifact.issue === evidence.issue;
  const compatibleEvidence =
    existingEvidence.length === 1 &&
    existingEvidence[0]!.artifact.digest === evidence.digest &&
    existingEvidence[0]!.artifact.actor === actor;
  const recordedSummary =
    summaryBody === undefined ||
    existingComments.some(
      (comment) =>
        comment.author === actor &&
        (comment.body === summaryBody ||
          comment.body.endsWith(`\n${summaryBody}`)),
    );
  if (compatibleBuild && compatibleEvidence && recordedSummary) {
    const issue = await githubAdapter.getIssue(evidence.issue);
    if (
      !booleanOption(parsed, "dry-run") &&
      ["claimed", "building", "repair"].includes(
        stateFromLabels(
          issue.labels,
          scope.policy.config.lifecycle?.statusAliases,
        ),
      )
    ) {
      await recordIssueState(
        githubAdapter,
        evidence.issue,
        "review",
        scope.policy.config,
      );
    }
    return success("Verification evidence is idempotently recorded", {
      pr: prNumber,
      sha: evidence.sha,
      evidenceDigest: evidence.digest,
      idempotent: true,
    });
  }
  if (
    (existingBuilds.length > 0 && !compatibleBuild) ||
    (existingEvidence.length > 0 && !compatibleEvidence)
  ) {
    throw new OutcomeError(
      "CONFLICT",
      "Current head has conflicting build evidence",
    );
  }
  if (booleanOption(parsed, "dry-run")) {
    return planned("Verification evidence post", {
      pr: prNumber,
      evidenceDigest: evidence.digest,
      sha: evidence.sha,
      build,
      ...(summaryBody === undefined ? {} : { untrustedSummary: summary }),
    });
  }
  const body = [
    ...(compatibleBuild ? [] : [encodeArtifact("build-record", build)]),
    ...(compatibleEvidence ? [] : [encodeArtifact("verification", evidence)]),
    ...(recordedSummary || summaryBody === undefined ? [] : [summaryBody]),
  ].join("\n");
  const comment = await postCommentRecover(
    githubAdapter,
    prNumber,
    body,
    actor,
  );
  const live = await githubAdapter.getPullRequest(prNumber);
  if (live.headSha !== evidence.sha) {
    throw new OutcomeError(
      "STALE",
      "Pull request head changed while evidence was posted",
    );
  }
  await recordIssueState(
    githubAdapter,
    evidence.issue,
    "review",
    scope.policy.config,
  );
  return success("Verification evidence posted", {
    pr: prNumber,
    sha: evidence.sha,
    evidenceDigest: evidence.digest,
    commentId: comment.id,
  });
}

/**
 * An epic opens its one pull request only when the branch from the trusted base
 * to HEAD is exactly its children's approved ranges, in plan order.
 * `undefined` means the issue is not an epic and opens as a single issue.
 */
async function epicOpenGate(
  commandContext: CommandContext,
  ready: Awaited<ReturnType<typeof assertBuildReady>>,
) {
  const linkage = await currentEpicLinkage(
    ready.github,
    ready.policy,
    ready.issue.number,
    ready.comments,
  );
  if (linkage.kind === "none") return undefined;
  if (linkage.kind === "unmaterialized") {
    throw new OutcomeError(
      "BLOCKED",
      "Epic plan is approved but its children are not materialized",
      { epic: ready.issue.number, planDigest: linkage.planDigest },
    );
  }
  const chain = await epicChain(
    commandContext,
    ready.github,
    ready.policy,
    linkage.children,
    ready.branch,
    ready.policy.commitSha,
    ready.sha,
  );
  if (!chain.complete) {
    throw new OutcomeError(
      "BLOCKED",
      "Epic branch is not exactly its children's approved ranges in order",
      {
        epic: ready.issue.number,
        branch: ready.branch,
        base: ready.policy.commitSha,
        head: ready.sha,
        cursor: chain.cursor,
        passed: chain.links.map((link) => link.issue),
        ...chain.failure,
      },
    );
  }
  return {
    epic: ready.issue.number,
    planDigest: linkage.planDigest,
    links: chain.links,
  };
}

async function commandBuildOpenPr(
  commandContext: CommandContext,
  parsed: ParsedArguments,
): Promise<Outcome> {
  rejectUnknownOptions(parsed, [
    "issue",
    "lane-nonce",
    "evidence",
    "title",
    "body",
    "deviations",
    "draft",
    "dry-run",
  ]);
  const issueNumber = integerOption(parsed, "issue");
  const laneNonce = requiredOption(parsed, "lane-nonce");
  const title = requiredOption(parsed, "title");
  const summary = requiredOption(parsed, "body");
  const deviations = requiredOption(parsed, "deviations");
  assertPullRequestContract(title, summary, deviations);
  const ready = await assertBuildReady(commandContext, issueNumber, laneNonce);
  refuseEpicChild(ready);
  const assembly = await epicOpenGate(commandContext, ready);
  const evidence = await readEvidenceFile(commandContext, parsed);
  const files = await commandContext.git.changedFiles(
    ready.policy.commitSha,
    ready.sha,
  );
  verifyEvidencePolicy(evidence, ready.policy, ready.sha, issueNumber, files);
  if (evidence.actor !== ready.actor) {
    throw new OutcomeError(
      "UNAUTHORIZED",
      "Evidence belongs to another builder",
    );
  }
  const build = BuildRecordSchema.parse({
    version: 1,
    kind: "build-record",
    ...workerIdentity(commandContext, ready.policy, "builder"),
    issue: issueNumber,
    sha: ready.sha,
    claimant: ready.actor,
    builder: ready.actor,
    laneNonce,
    claimTokenNonce: ready.claim.tokenNonce,
    policySha: ready.policy.commitSha,
    configDigest: ready.policy.configDigest,
    evidenceDigest: evidence.digest,
    createdAt: commandContext.clock.now().toISOString(),
  });
  if (
    ready.policy.config.authentication?.mode === "shared-login" &&
    (evidence.worker?.role !== "builder" ||
      evidence.worker.runId !== build.worker?.runId)
  ) {
    throw new OutcomeError(
      "UNAUTHORIZED",
      "Evidence belongs to a different builder run",
    );
  }
  const request = {
    head: ready.branch,
    base: ready.policy.refName,
    title,
    body: pullRequestBody({
      issue: issueNumber,
      summary,
      deviations,
      evidence,
      baseSha: ready.policy.commitSha,
      build,
      ...(assembly === undefined ? {} : { epicChildren: assembly.links }),
    }),
    draft: booleanOption(parsed, "draft"),
  };
  await assertPolicyCurrent(ready.github, ready.policy);
  if (booleanOption(parsed, "dry-run")) {
    return planned("Pull request creation and evidence post", {
      request,
      build,
      evidenceDigest: evidence.digest,
      ...(assembly === undefined ? {} : { epic: assembly }),
    });
  }
  const existing = (await ready.github.listPullRequests()).filter(
    (candidate) =>
      candidate.headRef === ready.branch &&
      candidate.author === ready.actor &&
      candidate.state.toLowerCase() === "open",
  );
  if (existing.length > 1)
    throw new OutcomeError(
      "CONFLICT",
      "Multiple pull requests use this issue branch",
    );
  const pr = existing[0] ?? (await ready.github.createPullRequest(request));
  if (pr.baseSha !== ready.policy.commitSha || pr.headSha !== ready.sha) {
    throw new OutcomeError(
      "STALE",
      "Created pull request does not match trusted base and builder head",
      {
        expectedBase: ready.policy.commitSha,
        actualBase: pr.baseSha,
        expectedHead: ready.sha,
        actualHead: pr.headSha,
      },
    );
  }
  parsed.options.set("pr", [String(pr.number)]);
  const publicationOptions = new Map<string, string[]>([
    ["pr", [String(pr.number)]],
    ["evidence", [requiredOption(parsed, "evidence")]],
    ["lane-nonce", [laneNonce]],
  ]);
  await commandVerifyWrite(commandContext, {
    positionals: [],
    options: publicationOptions,
  });
  const live = await ready.github.getPullRequest(pr.number);
  if (live.headSha !== ready.sha) {
    throw new OutcomeError("STALE", "Pull request head moved during creation");
  }
  for (const link of assembly?.links ?? []) {
    const child = await ready.github.getIssue(link.issue);
    if (
      stateFromLabels(
        child.labels,
        ready.policy.config.lifecycle?.statusAliases,
      ) === "review"
    ) {
      await ready.github.transitionStatusLabel(
        link.issue,
        child.labels,
        "status:ready-to-ship",
      );
    }
  }
  return success("Pull request opened with verified evidence", {
    pr: live.number,
    url: live.url,
    sha: live.headSha,
    evidenceDigest: evidence.digest,
    ...(assembly === undefined ? {} : { epic: assembly }),
  });
}

// The title and deviations rules mirror .github/workflows/reusable-pr-policy.yml,
// which target repositories install as their pull request policy.
const CONVENTIONAL_TITLE =
  /^(?:feat|fix|docs|refactor|perf|test|build|ci|chore|revert)(?:\([a-z0-9][a-z0-9._/-]*\))?!?: .{3,}$/;

export function assertPullRequestContract(
  title: string,
  summary: string,
  deviations: string,
): void {
  if (!CONVENTIONAL_TITLE.test(title)) {
    throw new OutcomeError(
      "INVALID_INPUT",
      'Pull request title must use Conventional Commits syntax, such as "fix(cli): reject an empty body"',
    );
  }
  if (summary.trim() === "") {
    throw new OutcomeError(
      "INVALID_INPUT",
      "Pull request body must not be empty",
    );
  }
  const disclosed = deviations.trim();
  if (
    disclosed !== "None." &&
    !(
      /^-\s+.+/im.test(disclosed) &&
      /^\s*Reason:\s+\S/im.test(disclosed) &&
      /^\s*Impact:\s+\S/im.test(disclosed)
    )
  ) {
    throw new OutcomeError(
      "INVALID_INPUT",
      'Deviations must be "None." or a bullet list whose entries include "Reason:" and "Impact:" lines',
    );
  }
}

// The policy counts every line that starts with "## " as a section and drops
// everything inside HTML comments, so builder text may contain neither.
// Demotes every line that renders as a level-two heading, so builder text can
// neither add a policy section nor shadow the Deviations disclosure.
function builderSection(text: string): string {
  return text
    .trim()
    .replace(/^( {0,3})##(?=[ \t]|$)/gm, "$1###")
    .replaceAll("<!--", "&lt;!--");
}

export function pullRequestBody(input: {
  issue: number;
  summary: string;
  deviations: string;
  evidence: VerificationEvidence;
  baseSha: string;
  build: BuildRecord;
  epicChildren?: readonly {
    issue: number;
    taskId: string;
    range: { baseSha: string; headSha: string; contentDigest: string };
  }[];
}): string {
  const { evidence, epicChildren } = input;
  const commands =
    evidence.commands.length === 0
      ? ["- No verification commands are configured."]
      : evidence.commands.map(
          (command) => `- \`${command.name}\`: \`${command.argv.join(" ")}\``,
        );
  return [
    "## Summary",
    builderSection(input.summary),
    "## Issue contract",
    [input.issue, ...(epicChildren ?? []).map((child) => child.issue)]
      .map((issue) => `Closes #${issue}`)
      .join("\n"),
    ...(epicChildren === undefined
      ? []
      : [
          "### Epic children",
          epicChildren
            .map(
              (child) =>
                `- #${child.issue} (task \`${child.taskId}\`): \`${child.range.baseSha}..${child.range.headSha}\` content \`${child.range.contentDigest}\``,
            )
            .join("\n"),
        ]),
    "## Verification",
    [`Verified at head \`${evidence.sha}\`:`, "", ...commands].join("\n"),
    "## Deviations",
    builderSection(input.deviations),
    "## Evidence",
    [
      `Verification evidence \`${evidence.digest}\` binds head \`${evidence.sha}\`.`,
      `Review range: \`${input.baseSha}..${evidence.sha}\`.`,
    ].join("\n"),
    encodeArtifact("build-record", input.build),
  ].join("\n\n");
}

function withoutArtifactMarkers(body: string): string {
  return body.replace(/<!--\s*agent-pipeline:[\s\S]*?(?:-->|$)/g, "");
}

/**
 * The `## Deviations` section a builder writes into the pull request body.
 *
 * A reduced review may drop the body's free narrative but never this: it is the
 * builder's disclosure that it departed from the issue contract, and it is the
 * one thing a reviewer must read no matter how small the diff. Hiding it would
 * make a trivial review a weaker gate rather than a cheaper one.
 */
export function deviationsFrom(body: string): string | undefined {
  const narrative = withoutArtifactMarkers(body);
  const match = /^##\s+Deviations\s*$/m.exec(narrative);
  if (match?.index === undefined) return undefined;
  const rest = narrative.slice(match.index + match[0].length);
  const next = /^##\s+/m.exec(rest);
  const section = (next?.index === undefined ? rest : rest.slice(0, next.index))
    // The closing reference is not part of the disclosure.
    .replace(/^\s*Closes #\d+\s*$/m, "")
    .trim();
  return section === "" ? undefined : section;
}

async function commandReviewScope(
  commandContext: CommandContext,
  parsed: ParsedArguments,
): Promise<Outcome> {
  const range = rangeInput(parsed);
  if (range !== undefined)
    return await commandRangeReviewScope(commandContext, parsed, range);
  rejectUnknownOptions(parsed, ["pr", "namespace"]);
  const githubAdapter = await github(commandContext);
  const scope = await reviewScope(githubAdapter, integerOption(parsed, "pr"));
  const requestedNamespace = requestedReviewNamespace(parsed, scope);
  const verified = await verifiedPullRequest(githubAdapter, scope);
  const [commits, issue] = await Promise.all([
    githubAdapter.listPullRequestCommits(scope.pr.number, scope.pr.headSha),
    githubAdapter.getIssue(verified.issue),
  ]);
  const expectedReading = await stageReading(
    commandContext.environment ?? process.env,
    scope.policy,
    issue,
  );
  const readingFailure =
    verified.kind === "builder"
      ? readingMismatch(verified.evidence.readingList, expectedReading)
      : undefined;
  const pushers = commits.flatMap((commit) =>
    [commit.author.login, commit.committer.login].filter(
      (login): login is string => login !== null,
    ),
  );
  const authenticationMode =
    scope.policy.config.authentication?.mode ?? "strict";
  const actorIndependenceEnforced =
    authenticationMode === "strict" || verified.kind === "operator";
  const trivial = scope.tier.tier === "trivial";
  // The PR body is free-form narrative a reduced review does not need to
  // carry; the title still says what the change claims to be.
  const namespaces = presentedNamespaces(scope, requestedNamespace);
  return success("Immutable review scope loaded", {
    rubric: await reviewRubric(scope.tier.tier),
    shape: "pull-request",
    pr: scope.pr.number,
    headSha: scope.pr.headSha,
    baseSha: scope.pr.baseSha,
    policySha: scope.policy.commitSha,
    configDigest: scope.policy.configDigest,
    files: scope.files,
    namespaces,
    requiredNamespaces: scope.requiredNamespaces,
    tier: scope.tier.tier,
    tierReasons: scope.tier.reasons,
    controlPlane: scope.controlPlane,
    highRisk: scope.highRisk,
    ...(verified.kind === "operator"
      ? { operatorLane: verified.lane }
      : { evidenceDigest: verified.evidence.digest }),
    verification:
      verified.kind === "operator"
        ? {
            sha: scope.pr.headSha,
            source: "required-ci",
            requiredChecks: scope.policy.config.github.requiredChecks,
            ...(expectedReading === undefined
              ? {}
              : { readingList: expectedReading }),
          }
        : {
            sha: verified.evidence.sha,
            evidenceDigest: verified.evidence.digest,
            verified: true,
            ...(expectedReading === undefined
              ? {}
              : {
                  readingList: expectedReading,
                  readingVerdict:
                    readingFailure === undefined
                      ? "matched"
                      : "request-changes",
                  readingFailure,
                }),
          },
    commits,
    authenticationMode,
    actorIndependenceEnforced,
    disallowedReviewers: actorIndependenceEnforced
      ? [...reviewParticipantActors(scope, verified, pushers)]
      : [],
    // The body's narrative is dropped on the trivial tier, but its
    // `## Deviations` section is carried through: that section is the builder
    // disclosing it departed from the issue contract, and a review that cannot
    // see it is a weaker gate rather than a cheaper one.
    untrusted: {
      title: scope.pr.title,
      issue: { number: issue.number, title: issue.title, body: issue.body },
      deviations: deviationsFrom(scope.pr.body) ?? null,
      ...(trivial ? {} : { body: withoutArtifactMarkers(scope.pr.body) }),
    },
  });
}

function requestedReviewNamespace(
  parsed: ParsedArguments,
  scope: ReviewClassification,
): string | undefined {
  const requestedNamespace = option(parsed, "namespace");
  if (
    requestedNamespace !== undefined &&
    !scope.namespaces.includes(requestedNamespace)
  ) {
    throw new OutcomeError(
      "UNAUTHORIZED",
      "Requested namespace is outside immutable review scope",
    );
  }
  return requestedNamespace;
}

// A trivial reviewer only ever acts on the one required namespace, so the
// other applicable namespaces are dead weight in its context. Nothing a gate
// reads is trimmed: the bound commits, policySha, configDigest,
// requiredNamespaces, evidenceDigest and disallowedReviewers are unchanged
// either way.
function presentedNamespaces(
  scope: ReviewClassification,
  requestedNamespace: string | undefined,
): string[] {
  return requestedNamespace !== undefined
    ? [requestedNamespace]
    : scope.tier.tier === "trivial"
      ? scope.requiredNamespaces
      : scope.namespaces;
}

async function commandRangeReviewScope(
  commandContext: CommandContext,
  parsed: ParsedArguments,
  input: RangeInput,
): Promise<Outcome> {
  rejectUnknownOptions(parsed, [...RANGE_FLAGS, "namespace"]);
  const githubAdapter = await github(commandContext);
  const scope = await rangeReviewScope(commandContext, githubAdapter, input);
  const requestedNamespace = requestedReviewNamespace(parsed, scope);
  const verified = await verifiedRange(githubAdapter, scope);
  const issue = await githubAdapter.getIssue(scope.issue);
  const expectedReading = await stageReading(
    commandContext.environment ?? process.env,
    scope.policy,
    issue,
  );
  const readingFailure = readingMismatch(
    verified.evidence.readingList,
    expectedReading,
  );
  const authenticationMode =
    scope.policy.config.authentication?.mode ?? "strict";
  const actorIndependenceEnforced = authenticationMode === "strict";
  return success("Immutable range review scope loaded", {
    rubric: await reviewRubric(scope.tier.tier),
    shape: "range",
    issue: scope.issue,
    range: scope.range,
    policySha: scope.policy.commitSha,
    configDigest: scope.policy.configDigest,
    files: scope.files,
    namespaces: presentedNamespaces(scope, requestedNamespace),
    requiredNamespaces: scope.requiredNamespaces,
    tier: scope.tier.tier,
    tierReasons: scope.tier.reasons,
    controlPlane: scope.controlPlane,
    highRisk: scope.highRisk,
    evidenceDigest: verified.evidence.digest,
    verification: {
      range: verified.evidence.range,
      contentDigest: scope.range.contentDigest,
      evidenceDigest: verified.evidence.digest,
      verified: true,
      ...(expectedReading === undefined
        ? {}
        : {
            readingList: expectedReading,
            readingVerdict:
              readingFailure === undefined ? "matched" : "request-changes",
            readingFailure,
          }),
    },
    // Read from local Git and supplied by the builder: untrusted narrative.
    commits: scope.commits,
    authenticationMode,
    actorIndependenceEnforced,
    disallowedReviewers: actorIndependenceEnforced
      ? [...rangeParticipantActors(verified)]
      : [],
    untrusted: {
      issue: { number: issue.number, title: issue.title, body: issue.body },
    },
  });
}

async function commandRangeReviewPrepare(
  commandContext: CommandContext,
  parsed: ParsedArguments,
  input: RangeInput,
): Promise<Outcome> {
  rejectUnknownOptions(parsed, RANGE_FLAGS);
  const adapter = await github(commandContext);
  const scope = await rangeReviewScope(commandContext, adapter, input);
  const verified = await verifiedRange(adapter, scope);
  const actor = await adapter.currentActor();
  requireRole(actor, scope.policy.config.roles.reviewers, "reviewer");
  if (
    scope.policy.config.authentication?.mode !== "shared-login" &&
    rangeParticipantActors(verified).has(actor)
  ) {
    throw new OutcomeError(
      "UNAUTHORIZED",
      "Review preparation requires an independent actor",
    );
  }
  const acquired = await commandContext.git.prepareReview(
    adapter.repository,
    input.baseSha,
    input.headSha,
    "local",
  );
  if (
    (await commandContext.git.rangeContentDigest(
      input.baseSha,
      input.headSha,
    )) !== scope.range.contentDigest
  ) {
    throw new OutcomeError("STALE", "Range content changed during acquisition");
  }
  return success("Immutable range patch acquired", {
    shape: "range",
    issue: scope.issue,
    range: scope.range,
    policySha: scope.policy.commitSha,
    files: scope.files,
    ...acquired,
  });
}

async function commandRangeReviewPost(
  commandContext: CommandContext,
  parsed: ParsedArguments,
  input: RangeInput,
): Promise<Outcome> {
  rejectUnknownOptions(parsed, [
    ...RANGE_FLAGS,
    "namespace",
    "verdict",
    "summary",
    "dry-run",
    "reading-digest",
  ]);
  const githubAdapter = await github(commandContext);
  const scope = await rangeReviewScope(commandContext, githubAdapter, input);
  const verified = await verifiedRange(githubAdapter, scope);
  const actor = await githubAdapter.currentActor();
  requireRole(actor, scope.policy.config.roles.reviewers, "reviewer");
  const identity = workerIdentity(commandContext, scope.policy, "reviewer");
  if (
    !independentRangeReviewer(scope.policy, verified, { actor, ...identity })
  ) {
    throw new OutcomeError(
      "UNAUTHORIZED",
      "Reviewer participated in the range claim, build, or evidence",
    );
  }
  const namespace = requiredOption(parsed, "namespace");
  if (!scope.namespaces.includes(namespace)) {
    throw new OutcomeError(
      "UNAUTHORIZED",
      "Review namespace is outside immutable scope",
    );
  }
  const readingList = hasRequiredReading(scope.policy.config)
    ? await stageReading(
        commandContext.environment ?? process.env,
        scope.policy,
        await githubAdapter.getIssue(scope.issue),
        option(parsed, "reading-digest"),
        true,
      )
    : undefined;
  const readingFailure = readingMismatch(
    verified.evidence.readingList,
    readingList,
  );
  const parsedVerdict = RangeVerdictSchema.safeParse({
    version: 1,
    kind: "range-verdict",
    ...identity,
    issue: scope.issue,
    range: scope.range,
    actor,
    role: "reviewer",
    policySha: scope.policy.commitSha,
    configDigest: scope.policy.configDigest,
    namespace,
    verdict:
      readingFailure === undefined
        ? requiredOption(parsed, "verdict")
        : "request-changes",
    summary:
      readingFailure === undefined
        ? requiredOption(parsed, "summary")
        : `${readingFailure}\n\n${requiredOption(parsed, "summary")}`,
    ...(readingList === undefined ? {} : { readingList }),
    createdAt: commandContext.clock.now().toISOString(),
  });
  if (!parsedVerdict.success) {
    throw new OutcomeError("INVALID_INPUT", "Review verdict is invalid", {
      issues: parsedVerdict.error.issues,
    });
  }
  if (booleanOption(parsed, "dry-run")) {
    return planned("Range verdict post", {
      shape: "range",
      verdict: parsedVerdict.data,
    });
  }
  const comment = await postCommentRecover(
    githubAdapter,
    scope.issue,
    encodeArtifact("range-verdict", parsedVerdict.data),
    actor,
  );
  if (parsedVerdict.data.verdict === "request-changes") {
    await recordIssueState(
      githubAdapter,
      scope.issue,
      "repair",
      scope.policy.config,
    );
  }
  return success("Range verdict posted", {
    shape: "range",
    verdict: parsedVerdict.data,
    commentId: comment.id,
  });
}

async function commandReviewCheck(
  commandContext: CommandContext,
  parsed: ParsedArguments,
): Promise<Outcome> {
  if (parsed.options.has("pr")) {
    throw new OutcomeError(
      "INVALID_INPUT",
      "review check reads only a range; a pull request is gated by ship check",
    );
  }
  const input = rangeInput(parsed)!;
  rejectUnknownOptions(parsed, RANGE_FLAGS);
  const githubAdapter = await github(commandContext);
  return success(
    "Range review is approved",
    await checkRange(commandContext, githubAdapter, input),
  );
}

/** The `review check` gate for one range; throws BLOCKED when it fails. */
async function checkRange(
  commandContext: CommandContext,
  githubAdapter: GitHubAdapter,
  input: RangeInput,
) {
  const scope = await rangeReviewScope(commandContext, githubAdapter, input);
  const verified = await verifiedRange(githubAdapter, scope);
  const latest = latestRangeVerdicts(verified.comments, scope);
  const issue = hasRequiredReading(scope.policy.config)
    ? await githubAdapter.getIssue(scope.issue)
    : undefined;
  const missingVerdicts = scope.requiredNamespaces.filter((namespace) => {
    const verdict = latest.get(namespace);
    return (
      verdict?.artifact.verdict !== "approve" ||
      (issue !== undefined &&
        (!readingMatchesPolicy(
          verdict?.artifact.readingList,
          scope.policy,
          issue,
        ) ||
          readingMismatch(
            verified.evidence.readingList,
            verdict?.artifact.readingList,
          ) !== undefined)) ||
      !independentRangeReviewer(scope.policy, verified, {
        actor: verdict.comment.author,
        worker: verdict.artifact.worker,
      })
    );
  });
  if (missingVerdicts.length > 0) {
    throw new OutcomeError(
      "BLOCKED",
      "Trusted independent range verdicts are missing",
      {
        shape: "range",
        contentDigest: scope.range.contentDigest,
        missingVerdicts,
      },
    );
  }
  return {
    shape: "range",
    issue: scope.issue,
    range: scope.range,
    contentDigest: scope.range.contentDigest,
    policySha: scope.policy.commitSha,
    configDigest: scope.policy.configDigest,
    requiredNamespaces: scope.requiredNamespaces,
    evidenceDigest: verified.evidence.digest,
    controlPlane: scope.controlPlane,
    highRisk: scope.highRisk,
    verdicts: scope.requiredNamespaces.map((namespace) => {
      const verdict = latest.get(namespace)!;
      return {
        namespace,
        actor: verdict.artifact.actor,
        range: verdict.artifact.range,
        commentId: verdict.comment.id,
      };
    }),
  };
}

async function commandReviewPrepare(
  commandContext: CommandContext,
  parsed: ParsedArguments,
): Promise<Outcome> {
  const range = rangeInput(parsed);
  if (range !== undefined)
    return await commandRangeReviewPrepare(commandContext, parsed, range);
  rejectUnknownOptions(parsed, ["pr", "sha"]);
  const number = integerOption(parsed, "pr");
  const sha = requiredSha(requiredOption(parsed, "sha"));
  const adapter = await github(commandContext);
  const scope = await reviewScope(adapter, number);
  if (scope.pr.headSha !== sha)
    throw new OutcomeError("STALE", "Review head changed");
  const verified = await verifiedPullRequest(adapter, scope);
  const actor = await adapter.currentActor();
  requireRole(actor, scope.policy.config.roles.reviewers, "reviewer");
  const participants = await adapter.listPullRequestCommitActors(number);
  if (
    (verified.kind === "operator" ||
      scope.policy.config.authentication?.mode !== "shared-login") &&
    reviewParticipantActors(scope, verified, participants).has(actor)
  ) {
    throw new OutcomeError(
      "UNAUTHORIZED",
      "Review preparation requires an independent actor",
    );
  }
  const acquired = await commandContext.git.prepareReview(
    adapter.repository,
    scope.pr.baseSha,
    sha,
  );
  const live = await adapter.getPullRequest(number);
  if (live.headSha !== sha || live.baseSha !== scope.pr.baseSha) {
    throw new OutcomeError(
      "STALE",
      "Review base or head moved during acquisition",
    );
  }
  return success("Immutable review patch acquired", {
    pr: number,
    headSha: sha,
    baseSha: scope.pr.baseSha,
    policySha: scope.policy.commitSha,
    files: scope.files,
    ...acquired,
  });
}

async function commandReviewPost(
  commandContext: CommandContext,
  parsed: ParsedArguments,
): Promise<Outcome> {
  const range = rangeInput(parsed);
  if (range !== undefined)
    return await commandRangeReviewPost(commandContext, parsed, range);
  rejectUnknownOptions(parsed, [
    "pr",
    "sha",
    "namespace",
    "verdict",
    "summary",
    "dry-run",
    "reading-digest",
  ]);
  const prNumber = integerOption(parsed, "pr");
  const expectedSha = requiredSha(requiredOption(parsed, "sha"));
  const githubAdapter = await github(commandContext);
  const scope = await reviewScope(githubAdapter, prNumber);
  if (scope.pr.headSha !== expectedSha) {
    throw new OutcomeError("STALE", "Pull request head changed");
  }
  const verified = await verifiedPullRequest(githubAdapter, scope);
  const [actor, pushers] = await Promise.all([
    githubAdapter.currentActor(),
    githubAdapter.listPullRequestCommitActors(prNumber),
  ]);
  requireRole(actor, scope.policy.config.roles.reviewers, "reviewer");
  const disallowed = reviewParticipantActors(scope, verified, pushers);
  const identity = workerIdentity(commandContext, scope.policy, "reviewer");
  if (
    !independentPullRequestReviewer(
      scope,
      verified,
      identity,
      actor,
      disallowed,
    )
  ) {
    throw new OutcomeError(
      "UNAUTHORIZED",
      "Reviewer participated in claim, build, evidence, PR authorship, or commits",
    );
  }
  const namespace = requiredOption(parsed, "namespace");
  if (!scope.namespaces.includes(namespace)) {
    throw new OutcomeError(
      "UNAUTHORIZED",
      "Review namespace is outside immutable scope",
    );
  }
  const readingList = hasRequiredReading(scope.policy.config)
    ? await stageReading(
        commandContext.environment ?? process.env,
        scope.policy,
        await githubAdapter.getIssue(verified.issue),
        option(parsed, "reading-digest"),
        true,
      )
    : undefined;
  const readingFailure =
    verified.kind === "builder"
      ? readingMismatch(verified.evidence.readingList, readingList)
      : undefined;
  const parsedVerdict = ReviewVerdictSchema.safeParse({
    version: 2,
    kind: "review-verdict",
    ...identity,
    sha: expectedSha,
    actor,
    role: "reviewer",
    policySha: scope.policy.commitSha,
    configDigest: scope.policy.configDigest,
    namespace,
    verdict:
      readingFailure === undefined
        ? requiredOption(parsed, "verdict")
        : "request-changes",
    summary:
      readingFailure === undefined
        ? requiredOption(parsed, "summary")
        : `${readingFailure}\n\n${requiredOption(parsed, "summary")}`,
    ...(readingList === undefined ? {} : { readingList }),
    createdAt: commandContext.clock.now().toISOString(),
  });
  if (!parsedVerdict.success) {
    throw new OutcomeError("INVALID_INPUT", "Review verdict is invalid", {
      issues: parsedVerdict.error.issues,
    });
  }
  if (booleanOption(parsed, "dry-run")) {
    return planned("Review verdict post", { verdict: parsedVerdict.data });
  }
  const comment = await postCommentRecover(
    githubAdapter,
    prNumber,
    encodeArtifact("review-verdict", parsedVerdict.data),
    actor,
  );
  const live = await githubAdapter.getPullRequest(prNumber);
  if (live.headSha !== expectedSha) {
    throw new OutcomeError(
      "STALE",
      "Pull request head changed during review post",
    );
  }
  if (parsedVerdict.data.verdict === "request-changes") {
    await recordIssueState(
      githubAdapter,
      verified.issue,
      "repair",
      scope.policy.config,
    );
  } else {
    let shipReady = false;
    try {
      await verifyShip(githubAdapter, prNumber);
      shipReady = true;
    } catch (error) {
      if (!(error instanceof OutcomeError) || error.outcome.code !== "BLOCKED")
        throw error;
    }
    if (shipReady)
      await recordIssueState(
        githubAdapter,
        verified.issue,
        "ready-to-ship",
        scope.policy.config,
      );
  }
  return success("Review verdict posted", {
    verdict: parsedVerdict.data,
    commentId: comment.id,
  });
}

async function inspectCi(
  githubAdapter: GitHubAdapter,
  scope: ReviewScope,
): Promise<Record<string, unknown>> {
  const latest = latestChecks(await githubAdapter.listChecks(scope.pr.headSha));
  const gating = [
    ...new Set([
      ...scope.policy.config.github.requiredChecks,
      ...scope.policy.config.ciHealing.optionalGatingChecks,
    ]),
  ];
  const pending = gating.filter((name) => {
    const check = latest.get(name);
    return check === undefined || check.status !== "completed";
  });
  const failures = gating
    .map((name) => latest.get(name))
    .filter(
      (check): check is GitHubCheck =>
        check !== undefined &&
        check.status === "completed" &&
        check.conclusion !== "success",
    );
  if (pending.length > 0) {
    return {
      classification: "pending",
      action: "wait",
      pr: scope.pr.number,
      sha: scope.pr.headSha,
      pending,
    };
  }
  if (failures.length === 0) {
    return {
      classification: "healthy",
      action: "review",
      pr: scope.pr.number,
      sha: scope.pr.headSha,
    };
  }
  const rerunnable = failures.filter(
    (check) =>
      scope.policy.config.ciHealing.flakyChecks.includes(check.name) &&
      check.runId !== undefined,
  );
  const classification =
    rerunnable.length === failures.length ? "rerunnable" : "builder";
  return {
    classification,
    action: classification === "rerunnable" ? "rerun" : "build-repair",
    pr: scope.pr.number,
    sha: scope.pr.headSha,
    failures,
    rerunnable,
  };
}

async function commandHealInspect(
  commandContext: CommandContext,
  parsed: ParsedArguments,
): Promise<Outcome> {
  rejectUnknownOptions(parsed, ["pr"]);
  const githubAdapter = await github(commandContext);
  const scope = await reviewScope(githubAdapter, integerOption(parsed, "pr"));
  return success("CI policy evaluated", await inspectCi(githubAdapter, scope));
}

async function commandHealRerun(
  commandContext: CommandContext,
  parsed: ParsedArguments,
): Promise<Outcome> {
  rejectUnknownOptions(parsed, ["pr", "run-id", "dry-run"]);
  const prNumber = integerOption(parsed, "pr");
  const runId = integerOption(parsed, "run-id");
  const githubAdapter = await github(commandContext);
  const scope = await reviewScope(githubAdapter, prNumber);
  const [actor, inspection, comments] = await Promise.all([
    githubAdapter.currentActor(),
    inspectCi(githubAdapter, scope),
    githubAdapter.listIssueComments(prNumber),
  ]);
  requireRole(actor, scope.policy.config.roles.ciHealers, "CI healer");
  const markers = trustedArtifacts(
    comments,
    "ci-rerun",
    scope.policy.config.roles.ciHealers,
  ).filter(
    ({ artifact, comment }) =>
      artifact.actor === comment.author &&
      artifact.pr === prNumber &&
      artifact.sha === scope.pr.headSha &&
      artifact.runId === runId &&
      artifact.policySha === scope.policy.commitSha,
  );
  const completed = new Set(
    markers
      .filter(({ artifact }) => artifact.action === "completed")
      .map(({ artifact }) => artifact.tokenNonce),
  );
  const abandoned = new Set(
    markers
      .filter(({ artifact }) => artifact.action === "abandoned")
      .map(({ artifact }) => artifact.tokenNonce),
  );
  const outstanding = markers
    .filter(
      ({ artifact }) =>
        artifact.action === "requested" &&
        !completed.has(artifact.tokenNonce) &&
        !abandoned.has(artifact.tokenNonce),
    )
    .sort((left, right) => left.comment.id - right.comment.id)[0]?.artifact;
  if (completed.size >= scope.policy.config.ciHealing.maxReruns) {
    throw new OutcomeError(
      "BLOCKED",
      "GitHub-authoritative rerun budget is exhausted",
    );
  }
  const observed = await githubAdapter.getWorkflowRun(runId);
  if (observed.headSha !== scope.pr.headSha)
    throw new OutcomeError("STALE", "Retry run is not the reviewed head");
  if (
    outstanding !== undefined &&
    (outstanding.actor !== actor || outstanding.runAttempt === undefined)
  ) {
    throw new OutcomeError(
      "BLOCKED",
      "Outstanding retry requires its owning actor and an execution-attempt identity",
    );
  }
  const recovering =
    outstanding !== undefined && observed.attempt! > outstanding.runAttempt!;
  const issued =
    outstanding !== undefined &&
    markers.some(
      ({ artifact }) =>
        artifact.action === "issued" &&
        artifact.tokenNonce === outstanding.tokenNonce,
    );
  if (issued && !recovering) {
    throw new OutcomeError(
      "UNKNOWN",
      "A retry may already have been transmitted; execution-attempt proof is required before recovery",
      {
        runId,
        tokenNonce: outstanding.tokenNonce,
        runAttempt: outstanding.runAttempt,
      },
    );
  }
  if (!recovering) {
    if (inspection.classification !== "rerunnable") {
      throw new OutcomeError(
        "BLOCKED",
        "CI state is not eligible for autonomous rerun",
        inspection,
      );
    }
    const eligible = inspection.rerunnable as GitHubCheck[];
    if (!eligible.some((check) => check.runId === runId)) {
      throw new OutcomeError(
        "UNAUTHORIZED",
        "Run is not a configured flaky gate",
      );
    }
  }
  const requested =
    outstanding ??
    CiRerunSchema.parse({
      version: 1,
      kind: "ci-rerun",
      action: "requested",
      pr: prNumber,
      sha: scope.pr.headSha,
      runId,
      actor,
      tokenNonce: randomUUID(),
      attempt: completed.size + 1,
      runAttempt: observed.attempt,
      policySha: scope.policy.commitSha,
      createdAt: commandContext.clock.now().toISOString(),
    });
  if (booleanOption(parsed, "dry-run")) {
    return planned("CI rerun", { requested });
  }
  if (outstanding === undefined) {
    await postCommentRecover(
      githubAdapter,
      prNumber,
      encodeArtifact("ci-rerun", requested),
      actor,
    );
  }
  const candidates = trustedArtifacts(
    await githubAdapter.listIssueComments(prNumber),
    "ci-rerun",
    scope.policy.config.roles.ciHealers,
  )
    .filter(
      ({ artifact }) =>
        artifact.action === "requested" &&
        artifact.pr === prNumber &&
        artifact.sha === scope.pr.headSha &&
        artifact.policySha === scope.policy.commitSha &&
        artifact.runId === runId &&
        artifact.attempt === requested.attempt &&
        !abandoned.has(artifact.tokenNonce),
    )
    .sort(
      (left, right) =>
        left.comment.createdAt.localeCompare(right.comment.createdAt) ||
        left.comment.id - right.comment.id,
    );
  if (candidates[0]?.artifact.tokenNonce !== requested.tokenNonce) {
    const abandoned = CiRerunSchema.parse({
      ...requested,
      action: "abandoned",
      createdAt: commandContext.clock.now().toISOString(),
    });
    await postCommentRecover(
      githubAdapter,
      prNumber,
      encodeArtifact("ci-rerun", abandoned),
      actor,
    );
    throw new OutcomeError("CONFLICT", "CI rerun race was lost");
  }
  if (!recovering) {
    await postCommentRecover(
      githubAdapter,
      prNumber,
      encodeArtifact("ci-rerun", { ...requested, action: "issued" }),
      actor,
    );
  }
  const run = recovering
    ? observed
    : await githubAdapter.rerunWorkflow(
        runId,
        scope.pr.headSha,
        requested.runAttempt!,
      );
  const completedMarker = CiRerunSchema.parse({
    ...requested,
    action: "completed",
    createdAt: commandContext.clock.now().toISOString(),
  });
  await postCommentRecover(
    githubAdapter,
    prNumber,
    encodeArtifact("ci-rerun", completedMarker),
    actor,
  );
  return success("CI rerun requested and read back", {
    marker: completedMarker,
    run,
  });
}

async function verifyShip(
  githubAdapter: GitHubAdapter,
  prNumber: number,
): Promise<{
  scope: ReviewScope;
  verified: VerifiedPullRequest;
  data: Record<string, unknown>;
}> {
  const scope = await reviewScope(githubAdapter, prNumber);
  if (scope.pr.state.toLowerCase() !== "open" || scope.pr.isDraft) {
    throw new OutcomeError(
      "BLOCKED",
      "Pull request must be open and non-draft",
    );
  }
  const currentBase = await requireCurrentBase(githubAdapter, scope.pr);
  const verified = await verifiedPullRequest(githubAdapter, scope);
  await requireActiveIssue(githubAdapter, verified.issue, scope.policy.config);
  const checks = latestChecks(await githubAdapter.listChecks(scope.pr.headSha));
  const requiredChecks = [
    ...new Set([
      ...scope.policy.config.github.requiredChecks,
      ...scope.policy.config.deployment.evidenceChecks,
    ]),
  ];
  const failedChecks = requiredChecks.filter(
    (name) =>
      checks.get(name)?.status !== "completed" ||
      checks.get(name)?.conclusion !== "success",
  );
  if (failedChecks.length > 0) {
    throw new OutcomeError("BLOCKED", "Required checks have not succeeded", {
      failedChecks,
    });
  }
  const comments = await githubAdapter.listIssueComments(prNumber);
  const latest = latestReviewVerdicts(comments, scope.policy, scope.pr.headSha);
  const issue = hasRequiredReading(scope.policy.config)
    ? await githubAdapter.getIssue(verified.issue)
    : undefined;
  const pushers = await githubAdapter.listPullRequestCommitActors(prNumber);
  const disallowed = reviewParticipantActors(scope, verified, pushers);
  const missingVerdicts = scope.requiredNamespaces.filter((namespace) => {
    const verdict = latest.get(namespace);
    return (
      verdict?.artifact.verdict !== "approve" ||
      (issue !== undefined &&
        (!readingMatchesPolicy(
          verdict?.artifact.readingList,
          scope.policy,
          issue,
        ) ||
          (verified.kind === "builder" &&
            readingMismatch(
              verified.evidence.readingList,
              verdict?.artifact.readingList,
            ) !== undefined))) ||
      !independentPullRequestReviewer(
        scope,
        verified,
        verdict.artifact,
        verdict.comment.author,
        disallowed,
      )
    );
  });
  if (missingVerdicts.length > 0) {
    throw new OutcomeError(
      "BLOCKED",
      "Trusted independent verdicts are missing",
      {
        missingVerdicts,
      },
    );
  }
  if (scope.policy.config.pullRequestPolicy.requireResolvedConversations) {
    const unresolved =
      await githubAdapter.unresolvedConversationCount(prNumber);
    if (unresolved > 0) {
      throw new OutcomeError(
        "BLOCKED",
        "Review conversations remain unresolved",
        {
          unresolved,
        },
      );
    }
  }
  if (scope.controlPlane || scope.highRisk) {
    const reviews = await githubAdapter.listPullRequestReviews(prNumber);
    const latestByActor = new Map<string, (typeof reviews)[number]>();
    for (const review of reviews) {
      const previous = latestByActor.get(review.author);
      if (
        previous === undefined ||
        review.submittedAt.localeCompare(previous.submittedAt) > 0 ||
        (review.submittedAt === previous.submittedAt && review.id > previous.id)
      ) {
        latestByActor.set(review.author, review);
      }
    }
    if (
      ![...latestByActor.values()].some(
        (review) =>
          review.commitSha === scope.pr.headSha &&
          review.state.toUpperCase() === "APPROVED" &&
          scope.policy.config.github.humanApprovers.includes(review.author) &&
          !disallowed.has(review.author),
      )
    ) {
      throw new OutcomeError(
        "BLOCKED",
        "Control-plane or high-risk changes require current human approval",
        {
          eligibleHumanApprovers:
            scope.policy.config.github.humanApprovers.filter(
              (actor) => !disallowed.has(actor),
            ),
          requirement:
            "A current native GitHub approval from a configured human who did not author, build, claim, or contribute commits to this PR. Shared-login worker verdicts do not replace this approval.",
        },
      );
    }
  }
  return {
    scope,
    verified,
    data: {
      pr: prNumber,
      sha: scope.pr.headSha,
      ...currentBase,
      policySha: scope.policy.commitSha,
      configDigest: scope.policy.configDigest,
      checks: requiredChecks,
      namespaces: scope.requiredNamespaces,
      ...(verified.kind === "operator"
        ? { operatorLane: verified.lane }
        : { evidenceDigest: verified.evidence.digest }),
      controlPlane: scope.controlPlane,
      highRisk: scope.highRisk,
    },
  };
}

async function commandShipCheck(
  commandContext: CommandContext,
  parsed: ParsedArguments,
): Promise<Outcome> {
  rejectUnknownOptions(parsed, ["pr", "sha"]);
  const githubAdapter = await github(commandContext);
  const verified = await verifyShip(githubAdapter, integerOption(parsed, "pr"));
  const expected = option(parsed, "sha");
  if (
    expected !== undefined &&
    requiredSha(expected) !== verified.scope.pr.headSha
  ) {
    throw new OutcomeError(
      "STALE",
      "Expected ship head does not match live head",
    );
  }
  return success("Pull request satisfies ship policy", verified.data);
}

// A merge lands every child of the epic at once. This reads the latest
// human-approved child list without requiring the plan to be current: the merge
// itself moves the default branch, and the list only records lifecycle state.
async function recordEpicChildrenState(
  githubAdapter: GitHubAdapter,
  config: PipelineConfig,
  epic: number,
  next: "merged" | "merge-queued",
): Promise<number[]> {
  const children =
    trustedEpicChildren(
      await githubAdapter.listIssueComments(epic),
      epic,
      config,
    ).at(-1)?.artifact.children ?? [];
  for (const child of children) {
    await recordIssueState(githubAdapter, child.issue, next, config);
  }
  return children.map((child) => child.issue);
}

async function retireConfirmedLane(
  commandContext: CommandContext,
  githubAdapter: GitHubAdapter,
  issue: number,
  headSha: string,
): Promise<
  LaneRetirement | { state: "failed"; issue: number; reason: string }
> {
  try {
    return await retireMergedLane({
      runner: commandContext.runner,
      cwd: commandContext.cwd,
      repository: githubAdapter.repository,
      issue,
      headSha,
    });
  } catch (error) {
    return {
      state: "failed",
      issue,
      reason:
        error instanceof OutcomeError
          ? error.outcome.message
          : "Unexpected error while retiring the managed lane",
    };
  }
}

async function commandShipEnqueue(
  commandContext: CommandContext,
  parsed: ParsedArguments,
): Promise<Outcome> {
  rejectUnknownOptions(parsed, ["pr", "sha", "dry-run"]);
  const prNumber = integerOption(parsed, "pr");
  const githubAdapter = await github(commandContext);
  const observed = await githubAdapter.getPullRequest(prNumber);
  if (observed.mergedAt != null && observed.mergeCommitSha != null) {
    const policy = await resolveDefaultPolicy(githubAdapter);
    requireRole(
      await githubAdapter.currentActor(),
      policy.config.roles.shippers,
      "shipper",
    );
    const expected = option(parsed, "sha");
    if (expected !== undefined && requiredSha(expected) !== observed.headSha) {
      throw new OutcomeError(
        "STALE",
        "Merged pull request differs from requested head",
      );
    }
    const operatorLane = await readOperatorLane(
      githubAdapter,
      observed,
      policy.config,
    );
    if (operatorLane !== undefined && operatorLane.sha !== observed.headSha) {
      throw new OutcomeError(
        "BLOCKED",
        "Merged operator pull request lacks a binding for its head",
      );
    }
    const identity =
      operatorLane ?? decodeArtifact(observed.body, "build-record");
    if (
      identity === undefined ||
      (identity.kind === "build-record" &&
        (identity.builder !== observed.author ||
          !policy.config.roles.builders.includes(identity.builder)))
    ) {
      throw new OutcomeError(
        "BLOCKED",
        "Merged pull request lacks a trusted issue identity",
      );
    }
    if (booleanOption(parsed, "dry-run")) {
      return planned("Confirmed merge lifecycle reconciliation", {
        pr: prNumber,
        issue: identity.issue,
        sha: observed.headSha,
        mergeCommitSha: observed.mergeCommitSha,
      });
    }
    await recordIssueState(
      githubAdapter,
      identity.issue,
      "merged",
      policy.config,
    );
    const children = await recordEpicChildrenState(
      githubAdapter,
      policy.config,
      identity.issue,
      "merged",
    );
    const retirement =
      identity.kind === "operator-lane"
        ? undefined
        : await retireConfirmedLane(
            commandContext,
            githubAdapter,
            identity.issue,
            observed.headSha,
          );
    return success("Merge is already confirmed", {
      ...(children.length === 0 ? {} : { children }),
      pr: prNumber,
      sha: observed.headSha,
      merged: true,
      mergeCommitSha: observed.mergeCommitSha,
      idempotent: true,
      ...(retirement === undefined ? {} : { retirement }),
    });
  }
  const verified = await verifyShip(githubAdapter, prNumber);
  const actor = await githubAdapter.currentActor();
  requireRole(actor, verified.scope.policy.config.roles.shippers, "shipper");
  const requestedSha = option(parsed, "sha");
  if (
    requestedSha !== undefined &&
    requiredSha(requestedSha) !== verified.scope.pr.headSha
  ) {
    throw new OutcomeError(
      "STALE",
      "Requested head differs from verified head",
    );
  }
  await requireActiveIssue(
    githubAdapter,
    verified.verified.issue,
    verified.scope.policy.config,
  );
  const currentBase = await requireCurrentBase(
    githubAdapter,
    verified.scope.pr,
  );
  const requireQueue =
    verified.scope.policy.config.merge.requireQueue ||
    currentBase.viaMergeQueue;
  const immediatelyLive = await githubAdapter.getPullRequest(prNumber);
  if (immediatelyLive.headSha !== verified.scope.pr.headSha) {
    throw new OutcomeError(
      "STALE",
      "Pull request head changed before merge mutation",
    );
  }
  if (booleanOption(parsed, "dry-run")) {
    return planned("Protected merge or queue request", {
      ...verified.data,
      actor,
      strategy: verified.scope.policy.config.merge.strategy,
      requireQueue,
    });
  }
  const after = await githubAdapter.mergeWithExpectedHead(
    prNumber,
    verified.scope.policy.config.merge.strategy,
    verified.scope.pr.headSha,
    requireQueue,
  );
  const merged =
    after.state.toLowerCase() === "closed" &&
    typeof after.mergedAt === "string" &&
    after.mergeCommitSha !== undefined &&
    after.mergeCommitSha !== null;
  const queue = merged
    ? { queued: false as const }
    : await githubAdapter.mergeQueueState(prNumber);
  const accepted =
    merged || queue.queued || (!requireQueue && after.autoMergeEnabled);
  if (!accepted) {
    throw new OutcomeError(
      "UNKNOWN",
      "Merge command did not produce a verified merge, queue, or auto-merge state",
      { state: after.state, queue, autoMerge: after.autoMergeEnabled },
    );
  }
  await recordIssueState(
    githubAdapter,
    verified.verified.issue,
    merged ? "merged" : "merge-queued",
    verified.scope.policy.config,
  );
  const children = await recordEpicChildrenState(
    githubAdapter,
    verified.scope.policy.config,
    verified.verified.issue,
    merged ? "merged" : "merge-queued",
  );
  const retirement =
    merged && verified.verified.kind === "builder"
      ? await retireConfirmedLane(
          commandContext,
          githubAdapter,
          verified.verified.issue,
          verified.scope.pr.headSha,
        )
      : undefined;
  return success("Protected merge state verified", {
    ...verified.data,
    ...(children.length === 0 ? {} : { children }),
    merged,
    queue,
    autoMergeEnabled: after.autoMergeEnabled,
    mergeCommitSha: after.mergeCommitSha,
    ...(retirement === undefined ? {} : { retirement }),
  });
}

async function verifiedDeployment(
  adapter: GitHubAdapter,
  prNumber: number,
  requestedId?: number,
) {
  const pr = await adapter.getPullRequest(prNumber);
  if (
    pr.state.toLowerCase() !== "closed" ||
    pr.mergedAt == null ||
    pr.mergeCommitSha == null
  ) {
    throw new OutcomeError(
      "BLOCKED",
      "Deployment requires a merged pull request and its actual merge SHA",
    );
  }
  const policy = await resolveDefaultPolicy(adapter);
  const config = policy.config.deployment;
  if (config.trustedActors.length === 0 || config.healthChecks.length === 0) {
    throw new OutcomeError(
      "BLOCKED",
      "Deployment requires configured external actors and health checks",
    );
  }
  const deployments = (
    await adapter.listDeployments(pr.mergeCommitSha, config.environment)
  )
    .filter(
      (deployment) =>
        deployment.sha === pr.mergeCommitSha &&
        deployment.environment === config.environment,
    )
    .sort((left, right) => right.id - left.id);
  const deployment = deployments[0];
  if (
    deployment === undefined ||
    (requestedId !== undefined && deployment.id !== requestedId)
  ) {
    throw new OutcomeError(
      "BLOCKED",
      "The requested deployment is not the latest deployment of the merged SHA",
    );
  }
  if (!config.trustedActors.includes(deployment.actor)) {
    throw new OutcomeError(
      "UNAUTHORIZED",
      "Deployment was not created by a configured external actor",
    );
  }
  const status = (await adapter.deploymentStatuses(deployment.id)).sort(
    (left, right) => right.id - left.id,
  )[0];
  if (
    status?.state !== "success" ||
    status.environment !== config.environment ||
    !config.trustedActors.includes(status.actor)
  ) {
    throw new OutcomeError(
      "BLOCKED",
      "Latest external deployment status is not trusted success",
    );
  }
  const checks = latestChecks(await adapter.listChecks(pr.mergeCommitSha));
  if (config.evidenceChecks.length > 0) {
    const headChecks =
      pr.headSha === pr.mergeCommitSha
        ? checks
        : latestChecks(await adapter.listChecks(pr.headSha));
    const missing = config.evidenceChecks.filter(
      (name) =>
        headChecks.get(name)?.status !== "completed" ||
        headChecks.get(name)?.conclusion !== "success",
    );
    if (missing.length > 0) {
      throw new OutcomeError(
        "BLOCKED",
        "PR-head deployment evidence checks have not succeeded",
        {
          missing,
          sha: pr.headSha,
          scope: "pull-request-head",
        },
      );
    }
  }
  const missing = config.healthChecks.filter(
    (name) =>
      checks.get(name)?.status !== "completed" ||
      checks.get(name)?.conclusion !== "success",
  );
  if (missing.length > 0) {
    throw new OutcomeError(
      "BLOCKED",
      "Merged deployment health checks have not succeeded",
      { missing, sha: pr.mergeCommitSha, scope: "merged-commit" },
    );
  }
  return {
    policy,
    identity: {
      pr: prNumber,
      sha: pr.mergeCommitSha,
      deploymentId: deployment.id,
      statusId: status.id,
      environment: deployment.environment,
      artifactId: deployment.artifactId,
      policySha: policy.commitSha,
      configDigest: policy.configDigest,
    },
    evidence: [...new Set([...config.evidenceChecks, ...config.healthChecks])],
    checkScopes: {
      evidence: { sha: pr.headSha, names: config.evidenceChecks },
      health: { sha: pr.mergeCommitSha, names: config.healthChecks },
    },
  };
}

async function commandDeploy(
  commandContext: CommandContext,
  parsed: ParsedArguments,
  action: "check" | "record",
): Promise<Outcome> {
  rejectUnknownOptions(parsed, ["pr", "deployment-id", "dry-run"]);
  const prNumber = integerOption(parsed, "pr");
  const githubAdapter = await github(commandContext);
  const verified = await verifiedDeployment(
    githubAdapter,
    prNumber,
    option(parsed, "deployment-id") === undefined
      ? undefined
      : integerOption(parsed, "deployment-id"),
  );
  if (action === "check") {
    return success("External deployment and health verified", {
      ...verified.identity,
      evidence: verified.evidence,
      checkScopes: verified.checkScopes,
    });
  }
  const actor = await githubAdapter.currentActor();
  requireRole(actor, verified.policy.config.roles.deployers, "deployer");
  const artifact = DeploymentRecordSchema.parse({
    version: 2,
    kind: "deployment",
    ...verified.identity,
    actor,
    status: "healthy",
    evidence: verified.evidence,
    createdAt: commandContext.clock.now().toISOString(),
  });
  if (booleanOption(parsed, "dry-run")) {
    return planned("Deployment state post", { artifact });
  }
  await postCommentRecover(
    githubAdapter,
    prNumber,
    encodeArtifact("deployment", artifact),
    actor,
  );
  return success("Deployment state recorded", { artifact });
}

async function commandRelease(
  commandContext: CommandContext,
  parsed: ParsedArguments,
  action: "authorize" | "check",
): Promise<Outcome> {
  rejectUnknownOptions(parsed, ["pr", "deployment-id", "decision", "dry-run"]);
  const prNumber = integerOption(parsed, "pr");
  const githubAdapter = await github(commandContext);
  const policy = await resolveDefaultPolicy(githubAdapter);
  const comments = await githubAdapter.listIssueComments(prNumber);
  const records = trustedArtifacts(
    comments,
    "release-authorization",
    policy.config.github.humanApprovers,
  ).filter(
    ({ artifact, comment }) =>
      artifact.actor === comment.author && artifact.pr === prNumber,
  );
  const decision = option(parsed, "decision", "authorize");
  if (decision !== "authorize" && decision !== "revoke") {
    throw new OutcomeError("INVALID_INPUT", "Release decision is invalid");
  }
  const actor =
    action === "authorize" ? await githubAdapter.currentActor() : undefined;
  if (
    actor !== undefined &&
    !policy.config.github.humanApprovers.includes(actor)
  ) {
    throw new OutcomeError("UNAUTHORIZED", "Actor cannot authorize release");
  }
  const latest = records.at(-1)?.artifact;
  const verified =
    decision === "revoke" && action === "authorize"
      ? undefined
      : await verifiedDeployment(
          githubAdapter,
          prNumber,
          option(parsed, "deployment-id") === undefined
            ? undefined
            : integerOption(parsed, "deployment-id"),
        );
  if (action === "check") {
    if (
      latest?.decision !== "authorize" ||
      verified === undefined ||
      Object.entries(verified.identity).some(
        ([key, value]) => latest[key as keyof typeof latest] !== value,
      )
    ) {
      throw new OutcomeError("BLOCKED", "Production release is not authorized");
    }
    return success("Release authorization and live deployment verified", {
      latest,
    });
  }
  if (decision === "revoke" && latest === undefined)
    throw new OutcomeError(
      "BLOCKED",
      "No release authorization exists to revoke",
    );
  if (actor === undefined)
    throw new OutcomeError(
      "UNAUTHORIZED",
      "Release mutation requires an authenticated actor",
    );
  const artifact = ReleaseAuthorizationSchema.parse({
    ...(verified?.identity ?? latest),
    version: 2,
    kind: "release-authorization",
    actor,
    decision,
    createdAt: commandContext.clock.now().toISOString(),
  });
  if (booleanOption(parsed, "dry-run")) {
    return planned("Release authorization post", { artifact });
  }
  await postCommentRecover(
    githubAdapter,
    prNumber,
    encodeArtifact("release-authorization", artifact),
    actor,
  );
  return success("Release authorization recorded", { artifact });
}

async function commandStatus(
  commandContext: CommandContext,
  parsed: ParsedArguments,
): Promise<Outcome> {
  rejectUnknownOptions(parsed, ["number"]);
  const githubAdapter = await github(commandContext);
  let policy: TrustedPolicy;
  try {
    policy = await resolveDefaultPolicy(githubAdapter);
  } catch (error) {
    if (error instanceof OutcomeError && error.outcome.code === "NOT_FOUND") {
      return success("Repository requires onboarding", {
        repository: githubAdapter.repository,
        next: "onboard",
      });
    }
    throw error;
  }
  const numberValue = option(parsed, "number");
  if (numberValue === undefined) {
    const resources = await githubAdapter.listOpenIssueResources();
    const lanes = resources.map((resource) =>
      resource.isPullRequest
        ? {
            kind: "pull-request",
            number: resource.number,
            state: resource.state,
            next: "review",
          }
        : {
            kind: "issue",
            number: resource.number,
            state: stateFromLabels(
              resource.labels,
              policy.config.lifecycle?.statusAliases,
            ),
          },
    );
    return success("Pipeline status inspected", {
      repository: githubAdapter.repository,
      policySha: policy.commitSha,
      configDigest: policy.configDigest,
      lanes,
    });
  }
  if (!/^[1-9]\d*$/.test(numberValue)) {
    throw new OutcomeError("INVALID_INPUT", "Status number must be positive");
  }
  const resource = await githubAdapter.getIssueResource(Number(numberValue));
  if (resource.isPullRequest) {
    const pr = await githubAdapter.getPullRequest(resource.number);
    const identity =
      (await readOperatorLane(githubAdapter, pr, policy.config)) ??
      decodeArtifact(pr.body, "build-record");
    return success("Pull request status inspected", {
      kind: "pull-request",
      number: pr.number,
      state: pr.state,
      headSha: pr.headSha,
      baseSha: pr.baseSha,
      next: pr.state.toLowerCase() === "open" ? "review" : "stop",
      ...(identity === undefined
        ? {}
        : {
            retryBudget: await readRetryBudget(
              githubAdapter,
              identity.issue,
              policy.config,
              {
                now: commandContext.clock.now(),
                environment: commandContext.environment ?? process.env,
              },
            ),
            spend: await readLaneSpend(
              githubAdapter,
              identity.issue,
              policy.config,
            ),
          }),
    });
  }
  const state = stateFromLabels(
    resource.labels,
    policy.config.lifecycle?.statusAliases,
  );
  return success("Issue status inspected", {
    kind: "issue",
    number: resource.number,
    state,
    allowed: allowedTransitions(state),
    spend: await readLaneSpend(githubAdapter, resource.number, policy.config),
    retryBudget: await readRetryBudget(
      githubAdapter,
      resource.number,
      policy.config,
      {
        now: commandContext.clock.now(),
        environment: commandContext.environment ?? process.env,
      },
    ),
  });
}

async function commandRetryReset(
  commandContext: CommandContext,
  parsed: ParsedArguments,
): Promise<Outcome> {
  rejectUnknownOptions(parsed, ["issue", "reason", "dry-run"]);
  const issue = integerOption(parsed, "issue");
  const adapter = await github(commandContext);
  const policy = await resolveDefaultPolicy(adapter);
  const actor = await adapter.currentActor();
  requireRole(actor, policy.config.github.humanApprovers, "human operator");
  const comments = await adapter.listIssueComments(issue);
  if (retryLaneIssue(comments, issue, policy.config) !== issue) {
    throw new OutcomeError(
      "INVALID_INPUT",
      "Reset the epic lane, not its child",
    );
  }
  await adapter.getIssue(issue);
  const parsedReset = RetryResetSchema.safeParse({
    version: 1,
    kind: "retry-reset",
    issue,
    actor,
    reason: requiredOption(parsed, "reason"),
    createdAt: commandContext.clock.now().toISOString(),
  });
  if (!parsedReset.success) {
    throw new OutcomeError(
      "INVALID_INPUT",
      "Retry reset requires a nonempty reason",
      {
        issues: parsedReset.error.issues,
      },
    );
  }
  if (booleanOption(parsed, "dry-run"))
    return planned("Retry budget reset", { artifact: parsedReset.data });
  await assertPolicyCurrent(adapter, policy);
  const comment = await postCommentRecover(
    adapter,
    issue,
    encodeArtifact("retry-reset", parsedReset.data),
    actor,
  );
  return success("Lane retry budgets reset", {
    issue,
    commentId: comment.id,
    artifact: parsedReset.data,
  });
}

const EPIC_MATERIALIZE_STOP =
  "epic plan approved; waiting for a human approver to run epic materialize";

const CHILD_BUILD_STATES: readonly LifecycleState[] = [
  "ready-for-agent",
  "claimed",
  "planned",
  "building",
  "repair",
];

/**
 * Routes an epic before its pull request exists: the first child whose range
 * has not passed `review check` is the one active stage, and a complete chain
 * routes the builder to open the single pull request.
 */
async function routeEpic(
  commandContext: CommandContext,
  githubAdapter: GitHubAdapter,
  policy: TrustedPolicy,
  epic: number,
  comments: readonly GitHubComment[],
  children: ReadonlyArray<{ taskId: string; issue: number }>,
): Promise<{
  next: NextOperation["next"];
  stop: string | null;
  target: Partial<OperationTarget>;
}> {
  const stop = (reason: string, target: Partial<OperationTarget> = {}) => ({
    next: null,
    stop: reason,
    target: { epic, ...target },
  });
  const claims = resolveClaimState(
    comments,
    epic,
    policy.config,
    policy.commitSha,
    policy.configDigest,
    commandContext.clock.now(),
  );
  const lane =
    claims.live[0] ??
    [...claims.lapsed, ...claims.released]
      .sort((first, second) => first.createdAt.localeCompare(second.createdAt))
      .at(-1);
  const branch =
    lane === undefined
      ? undefined
      : `agent-pipeline/issue-${epic}-${lane.laneNonce.slice(0, 8)}`;
  const tip =
    branch === undefined
      ? undefined
      : await commandContext.git.branchTip(branch);
  const located = { ...(branch === undefined ? {} : { branch }) };
  let base = policy.commitSha;
  let descends = true;
  if (tip !== undefined) {
    const known = await commandContext.git.hasCommit(policy.commitSha);
    descends = known && (await commandContext.git.isAncestor(base, tip));
    if (!descends) {
      const forked = known
        ? await commandContext.git.mergeBase(policy.commitSha, tip)
        : undefined;
      if (forked === undefined) {
        return stop(
          "the trusted default branch commit is not available locally; fetch it",
          located,
        );
      }
      base = forked;
    }
  }
  const chain: EpicChain =
    branch === undefined || tip === undefined
      ? {
          complete: false,
          links: [],
          cursor: base,
          failure: {
            child: children[0]!.issue,
            reason: "The epic branch does not exist",
          },
        }
      : await epicChain(
          commandContext,
          githubAdapter,
          policy,
          children,
          branch,
          base,
          tip,
        );
  if (chain.complete) {
    if (!descends) {
      return stop(
        "every child passed review; rebase the epic branch onto the current default branch before its pull request opens",
        located,
      );
    }
    return { next: "builder", stop: null, target: { epic, ...located } };
  }
  const child = chain.failure.child;
  if (child === undefined) {
    return stop(
      "the epic branch has commits after the last child range",
      located,
    );
  }
  const issue = await githubAdapter.getIssue(child);
  if (issue.state.toLowerCase() !== "open") {
    return stop(`child #${child} is closed`, { child, ...located });
  }
  const state = stateFromLabels(
    issue.labels,
    policy.config.lifecycle?.statusAliases,
  );
  if (CHILD_BUILD_STATES.includes(state)) {
    return {
      next: "builder",
      stop: null,
      target: { epic, child, childBase: chain.cursor, ...located },
    };
  }
  if (state === "review") {
    if (branch === undefined || chain.failure.located === undefined) {
      return stop(
        `child #${child} is in review without a current range on the epic branch; a human parks it and then returns it to ready-for-agent for a new range record and review`,
        { child, ...located },
      );
    }
    return {
      next: "reviewer",
      stop: null,
      target: {
        epic,
        child,
        range: {
          issue: child,
          branch,
          baseSha: chain.cursor,
          headSha: chain.failure.located.headSha,
          contentDigest: chain.failure.located.contentDigest,
        },
      },
    };
  }
  return stop(
    state === "parked" || state === "ready-for-human"
      ? `child #${child} is waiting on a human`
      : `child #${child} is ${state} before the epic pull request exists`,
    { child, ...located },
  );
}

async function commandOperateBind(
  commandContext: CommandContext,
  parsed: ParsedArguments,
): Promise<Outcome> {
  rejectUnknownOptions(parsed, ["issue", "pr", "dry-run"]);
  if (
    (commandContext.environment ?? process.env).AGENT_PIPELINE_ROLE !==
    undefined
  ) {
    throw new OutcomeError(
      "UNAUTHORIZED",
      "Only a human operator may bind an operator lane",
    );
  }
  const issueNumber = integerOption(parsed, "issue");
  const prNumber = integerOption(parsed, "pr");
  const adapter = await github(commandContext);
  const policy = await resolveDefaultPolicy(adapter);
  const actor = await adapter.currentActor();
  requireRole(actor, policy.config.github.humanApprovers, "human operator");
  const [issue, pr, issueComments, prComments] = await Promise.all([
    adapter.getIssueResource(issueNumber),
    adapter.getPullRequest(prNumber),
    adapter.listIssueComments(issueNumber),
    adapter.listIssueComments(prNumber),
  ]);
  if (issue.isPullRequest || issue.state.toLowerCase() !== "open") {
    throw new OutcomeError(
      "BLOCKED",
      "Operator binding requires an open issue",
    );
  }
  if (
    issue.labels.includes("type:epic") ||
    linkedEpicChild(issueComments, policy.config) !== undefined
  ) {
    throw new OutcomeError(
      "BLOCKED",
      "Operator binding requires a single-issue lane, not an epic or child",
    );
  }
  if (pr.author !== actor) {
    throw new OutcomeError(
      "UNAUTHORIZED",
      "The operator must author the pull request being bound",
    );
  }
  if (
    pr.state.toLowerCase() !== "open" ||
    pr.isDraft ||
    pr.autoMergeEnabled ||
    (await adapter.mergeQueueState(prNumber)).queued
  ) {
    throw new OutcomeError(
      "BLOCKED",
      "Operator binding requires an open, non-draft, unqueued pull request",
    );
  }
  if (pr.baseRef !== policy.refName || pr.baseSha !== policy.commitSha) {
    throw new OutcomeError(
      "MOVED",
      "Operator pull request must target the current trusted default branch",
    );
  }
  await requireCurrentBase(adapter, pr);
  assertOperatorClosingIssue(pr.body, issueNumber, adapter.repository);
  await adapter.assertPullRequestClosesIssue(prNumber, issueNumber);
  if (
    decodeArtifact(pr.body, "build-record") !== undefined ||
    trustedArtifacts(prComments, "build-record", policy.config.roles.builders)
      .length > 0
  ) {
    throw new OutcomeError(
      "CONFLICT",
      "A builder pull request cannot be bound as an operator lane",
    );
  }
  const claims = resolveLiveClaims(
    issueComments,
    issueNumber,
    policy.config,
    policy.commitSha,
    policy.configDigest,
    commandContext.clock.now(),
  );
  if (claims.length > 0) {
    throw new OutcomeError(
      "CONFLICT",
      "Operator binding cannot take over a live builder claim",
    );
  }
  const issueLane = operatorLaneForIssue(
    issueComments,
    issueNumber,
    policy.config,
  );
  const prLane = operatorLaneForPullRequest(prComments, pr, policy.config);
  if (
    (issueLane !== undefined &&
      (issueLane.pr !== prNumber || issueLane.actor !== actor)) ||
    (prLane !== undefined && prLane.issue !== issueNumber)
  ) {
    throw new OutcomeError(
      "CONFLICT",
      "Operator lane is already bound to a different issue or pull request",
    );
  }
  const conflicts = (await adapter.listPullRequests("open")).filter(
    (candidate) => {
      if (
        candidate.number === prNumber ||
        !policy.config.roles.builders.includes(candidate.author)
      )
        return false;
      const build = decodeArtifact(candidate.body, "build-record");
      return build?.issue === issueNumber && build.builder === candidate.author;
    },
  );
  if (conflicts.length > 0) {
    throw new OutcomeError(
      "CONFLICT",
      "Issue already has an active builder pull request",
    );
  }
  const existing = [issueLane, prLane].find(
    (lane) =>
      lane?.sha === pr.headSha &&
      lane.policySha === policy.commitSha &&
      lane.configDigest === policy.configDigest,
  );
  const lane =
    existing ??
    OperatorLaneSchema.parse({
      version: 1,
      kind: "operator-lane",
      issue: issueNumber,
      pr: prNumber,
      sha: pr.headSha,
      actor,
      policySha: policy.commitSha,
      configDigest: policy.configDigest,
      createdAt: commandContext.clock.now().toISOString(),
    });
  const body = encodeArtifact("operator-lane", lane);
  const published = (comments: readonly GitHubComment[]) =>
    comments.find(
      (comment) => comment.author === actor && comment.body === body,
    );
  const issueRecord = published(issueComments);
  const prRecord = published(prComments);
  if (booleanOption(parsed, "dry-run")) {
    return planned("Operator lane binding", { operatorLane: lane });
  }
  await assertPolicyCurrent(adapter, policy);
  const live = await adapter.getPullRequest(prNumber);
  if (
    live.headSha !== pr.headSha ||
    live.baseSha !== pr.baseSha ||
    live.body !== pr.body ||
    live.state.toLowerCase() !== "open" ||
    live.isDraft
  ) {
    throw new OutcomeError(
      "STALE",
      "Pull request changed before operator binding",
    );
  }
  const issueComment =
    issueRecord ??
    (await postCommentRecover(adapter, issueNumber, body, actor));
  const prComment =
    prRecord ?? (await postCommentRecover(adapter, prNumber, body, actor));
  const after = await adapter.getPullRequest(prNumber);
  if (
    after.headSha !== pr.headSha ||
    after.baseSha !== pr.baseSha ||
    after.body !== pr.body ||
    after.state.toLowerCase() !== "open" ||
    after.isDraft
  ) {
    throw new OutcomeError(
      "STALE",
      "Pull request changed during operator binding",
    );
  }
  await assertPolicyCurrent(adapter, policy);
  const observed = await readOperatorLane(adapter, after, policy.config);
  if (stableJson(observed) !== stableJson(lane)) {
    throw new OutcomeError(
      "CONFLICT",
      "Operator lane binding changed during publication",
    );
  }
  const state = stateFromLabels(
    issue.labels,
    policy.config.lifecycle?.statusAliases,
  );
  if (
    state !== "review" &&
    (existing === undefined ||
      issueRecord === undefined ||
      prRecord === undefined ||
      [
        "needs-triage",
        "ready-for-human",
        "ready-for-agent",
        "claimed",
        "planned",
        "building",
      ].includes(state))
  ) {
    await adapter.transitionStatusLabel(
      issueNumber,
      issue.labels,
      "status:review",
    );
  }
  return success("Operator lane bound", {
    operatorLane: lane,
    issueCommentId: issueComment.id,
    prCommentId: prComment.id,
    idempotent: issueRecord !== undefined && prRecord !== undefined,
  });
}

async function commandOperate(
  commandContext: CommandContext,
  parsed: ParsedArguments,
): Promise<Outcome> {
  try {
    return await calculateNextOperation(commandContext, parsed);
  } catch (error) {
    const limit = rateLimitFromError(error);
    if (limit !== undefined && error instanceof OutcomeError) {
      throw new OutcomeError("RATE_LIMITED", error.message, {
        ...limit,
        phase: "waiting",
        next: null,
        stop: "rate-limited",
        cause: error.outcome,
      });
    }
    throw error;
  }
}

async function calculateNextOperation(
  commandContext: CommandContext,
  parsed: ParsedArguments,
): Promise<Outcome> {
  rejectUnknownOptions(parsed, ["issue", "pr", "number"]);
  const issue = option(parsed, "issue");
  const pr = option(parsed, "pr");
  const number = option(parsed, "number");
  if (issue === undefined && pr === undefined && number === undefined) {
    const githubAdapter = await github(commandContext);
    const resources = await githubAdapter.listOpenIssueResources();
    const lanes = [];
    for (const resource of resources) {
      const routed = await commandOperate(commandContext, {
        positionals: [],
        options: new Map([["number", [String(resource.number)]]]),
      });
      lanes.push(routed.data);
    }
    return success("Next operations calculated", {
      lanes,
    });
  }
  if (issue !== undefined || (number !== undefined && pr === undefined)) {
    const value = issue ?? number!;
    if (!/^[1-9]\d*$/.test(value)) {
      throw new OutcomeError("INVALID_INPUT", "Issue number is invalid");
    }
    const githubAdapter = await github(commandContext);
    const resource = await githubAdapter.getIssueResource(Number(value));
    if (!resource.isPullRequest) {
      const policy = await resolveDefaultPolicy(githubAdapter);
      const state = stateFromLabels(
        resource.labels,
        policy.config.lifecycle?.statusAliases,
      );
      const target: OperationTarget = {
        kind: "issue",
        number: resource.number,
        issue: resource.number,
      };
      let retryBudget: Reading<RetryBudget> | undefined;
      let spend: Reading<LaneSpend> | undefined = undefined;
      const answer = (
        next: NextOperation["next"],
        stop: string | null,
        extra: Partial<OperationTarget> = {},
      ) =>
        success("Next issue operation calculated", {
          target: { ...target, ...extra },
          current: state,
          next,
          stop,
          policySha: policy.commitSha,
          baseSha: policy.commitSha,
          configDigest: policy.configDigest,
          ...(retryBudget === undefined ? {} : { retryBudget }),
          ...(spend === undefined ? {} : { spend }),
        });
      if (resource.state.toLowerCase() !== "open")
        return answer(null, "issue is closed");
      let comments: GitHubComment[];
      try {
        comments = await githubAdapter.listIssueComments(resource.number);
      } catch (error) {
        if (
          error instanceof OutcomeError &&
          error.outcome.code === "RATE_LIMITED"
        )
          throw error;
        const failure = failureFromUnknown(error);
        retryBudget = unreadable(`${failure.code}: ${failure.message}`);
        return answer(null, "retry-budget-unreadable");
      }
      const link = linkedEpicChild(comments, policy.config);
      if (link !== undefined) {
        return answer(
          null,
          `child of epic #${link.epic}; it lands inside the epic lane`,
        );
      }
      spend = await readLaneSpend(
        githubAdapter,
        resource.number,
        policy.config,
        comments,
      );
      if (spendCapReached(spend)) return answer(null, "spend-cap-reached");
      let prs: GitHubPullRequest[];
      try {
        prs = await githubAdapter.listPullRequests("all");
      } catch (error) {
        if (
          error instanceof OutcomeError &&
          error.outcome.code === "RATE_LIMITED"
        )
          throw error;
        const failure = failureFromUnknown(error);
        retryBudget = unreadable(`${failure.code}: ${failure.message}`);
        return answer(null, "retry-budget-unreadable");
      }
      retryBudget = await readRetryBudget(
        githubAdapter,
        resource.number,
        policy.config,
        {
          comments,
          pullRequests: prs,
          now: commandContext.clock.now(),
          environment: commandContext.environment ?? process.env,
        },
      );
      const budgetStop = retryBudgetStop(retryBudget);
      if (budgetStop !== undefined) return answer(null, budgetStop);
      const epic = resource.labels.includes("type:epic");
      const linkageOf = async (): Promise<
        EpicLinkage | { kind: "invalid"; reason: string }
      > => {
        try {
          return await currentEpicLinkage(
            githubAdapter,
            policy,
            resource.number,
            comments,
          );
        } catch (error) {
          if (
            error instanceof OutcomeError &&
            ["BLOCKED", "MALFORMED"].includes(error.outcome.code)
          ) {
            return { kind: "invalid", reason: error.outcome.message };
          }
          throw error;
        }
      };
      if (state === "parked" || state === "ready-for-human") {
        if (
          epic &&
          state === "ready-for-human" &&
          (await linkageOf()).kind === "unmaterialized"
        ) {
          return answer(null, EPIC_MATERIALIZE_STOP);
        }
        return answer(
          null,
          routeState(state).kind === "stop"
            ? "waiting on a human"
            : "not dispatchable",
        );
      }
      const operatorLane = operatorLaneForIssue(
        comments,
        resource.number,
        policy.config,
      );
      if (operatorLane !== undefined) {
        const candidate = await githubAdapter.getPullRequest(operatorLane.pr);
        const binding = await readOperatorLane(
          githubAdapter,
          candidate,
          policy.config,
        );
        if (binding === undefined) {
          return answer(
            null,
            "operator lane publication is incomplete; the operator must bind again",
          );
        }
        return await commandOperate(commandContext, {
          positionals: [],
          options: new Map([["pr", [String(candidate.number)]]]),
        });
      }
      const linked = prs.filter((candidate) => {
        if (!policy.config.roles.builders.includes(candidate.author))
          return false;
        const build = decodeArtifact(candidate.body, "build-record");
        return (
          build?.issue === resource.number && build.builder === candidate.author
        );
      });
      const open = linked.filter(
        (candidate) => candidate.state.toLowerCase() === "open",
      );
      if (open.length > 1)
        throw new OutcomeError(
          "CONFLICT",
          "Issue has multiple active pull requests",
        );
      const candidate =
        open[0] ?? linked.find((entry) => entry.mergedAt != null);
      if (candidate !== undefined) {
        const routed = await commandOperate(commandContext, {
          positionals: [],
          options: new Map([["pr", [String(candidate.number)]]]),
        });
        return routed;
      }
      if (epic) {
        const { plan, approval, checked } = currentEpicRecords(
          comments,
          resource.number,
          policy,
        );
        if (plan === undefined) return answer("planner", null);
        if (approval?.artifact.decision !== "approve")
          return answer(null, "plan awaits human approval");
        if (!checked) return answer("plan-checker", null);
        const linkage = await linkageOf();
        if (linkage.kind === "invalid")
          return answer(null, `epic children are invalid: ${linkage.reason}`);
        if (linkage.kind !== "linked")
          return answer(null, EPIC_MATERIALIZE_STOP);
        const routed = await routeEpic(
          commandContext,
          githubAdapter,
          policy,
          resource.number,
          comments,
          linkage.children,
        );
        return answer(routed.next, routed.stop, routed.target);
      }
      const route = routeState(state);
      return answer(
        route.kind === "role" ? route.role : null,
        route.kind === "stop" ? route.reason : null,
      );
    }
    parsed.options.set("pr", [value]);
  }
  const prNumber = integerOption(parsed, "pr");
  const githubAdapter = await github(commandContext);
  const live = await githubAdapter.getPullRequest(prNumber);
  const routingPolicy = await resolvePullRequestBasePolicy(githubAdapter, live);
  const operatorLane = await readOperatorLane(
    githubAdapter,
    live,
    routingPolicy.config,
  );
  const buildIdentity = decodeArtifact(live.body, "build-record");
  const linkedIssue = operatorLane?.issue ?? buildIdentity?.issue;
  const target: OperationTarget = {
    kind: "pull-request",
    number: prNumber,
    sha: live.headSha,
    ...(linkedIssue === undefined ? {} : { issue: linkedIssue }),
  };
  let spend: Reading<LaneSpend> | undefined;
  const answer = (
    next: NextOperation["next"],
    stop: string | null,
    extra: Record<string, unknown> = {},
  ) =>
    success("Next PR operation calculated", {
      target,
      ...(operatorLane === undefined ? {} : { lane: "operator" }),
      next,
      stop,
      baseSha: live.baseSha,
      policySha: live.baseSha,
      ...(spend === undefined ? {} : { spend }),
      ...extra,
    });
  if (live.state.toLowerCase() !== "open") {
    return answer(
      null,
      live.mergedAt != null
        ? "pull request is merged"
        : "pull request is closed",
    );
  }
  if (
    operatorLane === undefined &&
    buildIdentity === undefined &&
    routingPolicy.config.github.humanApprovers.includes(live.author)
  ) {
    return answer(null, "operator must bind the pull request to its issue");
  }
  if (linkedIssue !== undefined) {
    const issue = await githubAdapter.getIssue(linkedIssue);
    if (issue.state.toLowerCase() !== "open")
      return answer(null, "issue is closed");
    const policy = routingPolicy;
    const reason = inactiveIssueReason(issue, policy.config);
    if (reason !== undefined) return answer(null, reason);
    spend = await readLaneSpend(githubAdapter, linkedIssue, policy.config);
    if (spendCapReached(spend)) return answer(null, "spend-cap-reached");
    const retryBudget = await readRetryBudget(
      githubAdapter,
      linkedIssue,
      policy.config,
      {
        now: commandContext.clock.now(),
        environment: commandContext.environment ?? process.env,
      },
    );
    const stop = retryBudgetStop(retryBudget);
    if (stop !== undefined) return answer(null, stop, { retryBudget });
  }
  if (live.isDraft && operatorLane !== undefined)
    return answer(null, "operator must mark the pull request ready for review");
  if (live.isDraft)
    return answer("builder", null, { reason: "pull request is draft" });
  const queue = await githubAdapter.mergeQueueState(prNumber);
  if (queue.queued || live.autoMergeEnabled)
    return answer(null, "merge is queued", { queue });
  try {
    await requireCurrentBase(githubAdapter, live);
  } catch (error) {
    if (error instanceof OutcomeError && error.outcome.code === "STALE") {
      return answer(
        operatorLane === undefined ? "builder" : null,
        operatorLane === undefined
          ? null
          : "operator must synchronize the pull request and bind again",
        {
          reason: error.outcome.message,
          blocked: error.outcome,
        },
      );
    }
    throw error;
  }
  const scope = await reviewScope(githubAdapter, prNumber);
  try {
    await verifiedPullRequest(githubAdapter, scope);
  } catch (error) {
    if (
      error instanceof OutcomeError &&
      ["BLOCKED", "STALE"].includes(error.outcome.code)
    ) {
      return answer(
        operatorLane === undefined ? "builder" : null,
        operatorLane === undefined
          ? null
          : "operator must update the pull request and bind again",
        {
          reason:
            operatorLane === undefined
              ? "current build evidence is missing or stale"
              : "current operator binding is missing or stale",
          blocked: error.outcome,
        },
      );
    }
    throw error;
  }
  if (
    operatorLane !== undefined &&
    [
      ...latestReviewVerdicts(
        await githubAdapter.listIssueComments(prNumber),
        scope.policy,
        scope.pr.headSha,
      ).values(),
    ].some(({ artifact }) => artifact.verdict === "request-changes")
  ) {
    return answer(null, "operator changes are required");
  }
  const ci = await inspectCi(githubAdapter, scope);
  if (ci.classification === "pending") {
    return answer(null, "CI is pending", { ci });
  }
  if (ci.classification === "rerunnable") {
    return answer("ci-healer", null, { ci });
  }
  if (ci.classification === "builder") {
    return answer(
      operatorLane === undefined ? "builder" : null,
      operatorLane === undefined ? null : "operator must repair failing CI",
      {
        ci:
          operatorLane === undefined
            ? ci
            : { ...ci, action: "operator-repair" },
      },
    );
  }
  try {
    const ship = await verifyShip(githubAdapter, prNumber);
    return answer("shipper", null, { ship: ship.data });
  } catch (error) {
    if (error instanceof OutcomeError && error.outcome.code === "STALE") {
      return answer(
        operatorLane === undefined ? "builder" : null,
        operatorLane === undefined
          ? null
          : "operator must update the pull request and bind again",
        {
          reason: error.outcome.message,
          blocked: error.outcome,
        },
      );
    }
    if (error instanceof OutcomeError && error.outcome.code === "BLOCKED") {
      if (error.outcome.message.includes("human approval")) {
        return answer(null, "current human review is required", {
          blocked: error.outcome,
        });
      }
      const comments = await githubAdapter.listIssueComments(prNumber);
      const changes = trustedArtifacts(
        comments,
        "review-verdict",
        scope.policy.config.roles.reviewers,
      )
        .filter(
          ({ artifact, comment }) =>
            artifact.actor === comment.author &&
            artifact.sha === scope.pr.headSha &&
            artifact.policySha === scope.policy.commitSha,
        )
        .at(-1)?.artifact;
      return answer(
        operatorLane === undefined && changes?.verdict === "request-changes"
          ? "builder"
          : "reviewer",
        null,
        {
          blocked: error.outcome,
        },
      );
    }
    throw error;
  }
}

function setOption(
  parsed: ParsedArguments,
  name: string,
  value: string | undefined,
): void {
  if (value !== undefined && !parsed.options.has(name)) {
    parsed.options.set(name, [value]);
  }
}

export async function executeCommand(
  argv: readonly string[],
  environment: CommandEnvironment,
): Promise<Outcome> {
  return await withRetryReporting(() => executeCommandOnce(argv, environment));
}

async function executeCommandOnce(
  argv: readonly string[],
  environment: CommandEnvironment,
): Promise<Outcome> {
  const parsed = parseArguments(argv);
  const [group, second, third, ...extra] = parsed.positionals;
  if (extra.length > 0) {
    throw new OutcomeError(
      "INVALID_INPUT",
      `Unexpected positional arguments: ${extra.join(", ")}`,
    );
  }
  parsed.positionals = [];
  const commandContext = context(environment);
  const boardAccess = (repository: string): Promise<BoardAccess> => {
    const adapter = new GitHubAdapter(
      commandContext.runner,
      repository,
      commandContext.cwd,
    );
    return Promise.resolve({
      adapter,
      policy: () => resolveDefaultPolicy(adapter),
    });
  };

  if (group === "init" && second === undefined)
    return await commandInit(commandContext, parsed);
  if (group === "onboard" && (second === undefined || second === "inspect"))
    return await commandOnboard(commandContext, parsed);
  if (group === "docs") return await commandDocs(parsed, second);
  if (group === "config" && second === "user")
    return await commandConfigUser(commandContext, parsed);
  if (group === "board" && second === undefined) {
    // The adapter scopes every call by API path rather than by cwd, so one
    // process can read many repositories without changing directory.
    return await commandBoard(commandContext, parsed, boardAccess);
  }
  if (group === "sweep" && second === undefined) {
    return await commandSweep(commandContext, parsed, boardAccess);
  }
  if (
    group === "decide" &&
    ["next", "record", "list", "show", "scope"].includes(second ?? "")
  ) {
    return await commandDecide(commandContext, parsed, second!);
  }
  if (
    group === "handoff" &&
    ["capture", "seal", "read", "claim"].includes(second ?? "")
  ) {
    // The GitHub resolution is passed as a thunk so a `handoff` verb that
    // refuses on its own arguments does so without a network read first.
    return await commandHandoff(
      commandContext,
      parsed,
      second!,
      async (): Promise<OrchestratorGitHub> => {
        const adapter = await github(commandContext);
        return { adapter, policy: await resolveDefaultPolicy(adapter) };
      },
    );
  }
  if (group === "config" && second === "validate")
    return await commandConfigValidate(commandContext, parsed);
  if (group === "repository" && second === "doctor")
    return await commandDoctor(commandContext, parsed);
  if (group === "retry" && second === "reset" && third === undefined)
    return await commandRetryReset(commandContext, parsed);
  if (group === "report" && second === undefined)
    return await commandReport(commandContext, parsed);
  if (group === "triage") {
    if (second === "approve")
      return await commandTriageApply(commandContext, parsed, true);
    if (/^[1-9]\d*$/.test(second ?? "")) {
      setOption(parsed, "issue", second);
      return parsed.options.has("state")
        ? await commandTriageApply(commandContext, parsed)
        : await commandTriageInspect(commandContext, parsed);
    }
    if (second === "inspect")
      return await commandTriageInspect(commandContext, parsed);
    if (second === "apply")
      return await commandTriageApply(commandContext, parsed);
  }
  if (group === "plan" && second === "validate")
    return await commandPlanValidate(commandContext, parsed);
  if (group === "plan-epic") {
    if (second === "inspect") {
      if (third !== undefined)
        throw new OutcomeError(
          "INVALID_INPUT",
          "plan-epic inspect accepts only --issue",
        );
      return await commandPlanEpicInspect(commandContext, parsed);
    }
    if (second === "approve")
      return await commandPlanEpicApprove(commandContext, parsed);
    if (second === "check")
      return await commandCheckEpicPlan(commandContext, parsed);
    if (/^[1-9]\d*$/.test(second ?? "")) setOption(parsed, "issue", second);
    else if (second !== undefined && second !== "propose") {
      throw new OutcomeError(
        "INVALID_INPUT",
        `Unknown plan-epic command: ${second}`,
      );
    }
    return await commandPlanEpicPropose(commandContext, parsed);
  }
  if (group === "check-epic-plan") {
    if (/^[1-9]\d*$/.test(second ?? "")) setOption(parsed, "issue", second);
    return await commandCheckEpicPlan(commandContext, parsed);
  }
  if (group === "epic" && second === "materialize" && third === undefined)
    return await commandEpicMaterialize(commandContext, parsed);
  if (
    group === "claim" &&
    ["acquire", "release", "status", "renew"].includes(second ?? "")
  ) {
    return await claimOperation(
      commandContext,
      parsed,
      second as "acquire" | "release" | "status" | "renew",
    );
  }
  if (group === "verify" && second === "commands")
    return await commandVerifyCommands(commandContext, parsed);
  if (group === "verify" && second === "write")
    return await commandVerifyWrite(commandContext, parsed);
  if (group === "build") {
    if (second === "ci-findings" && third === undefined)
      return await commandBuildCiFindings(commandContext, parsed);
    if (second === "sync") {
      if (third !== undefined)
        throw new OutcomeError(
          "INVALID_INPUT",
          "build sync accepts only --issue, --lane-nonce, optional --pr and --keep-conflicts or --continue",
        );
      return await commandBuildSync(commandContext, parsed);
    }
    if (second === "commit")
      return await commandBuildCommit(commandContext, parsed);
    if (second === "push")
      return await commandBuildPush(commandContext, parsed);
    if (/^[1-9]\d*$/.test(second ?? "")) {
      setOption(parsed, "issue", second);
      return await claimOperation(commandContext, parsed, "acquire");
    }
    if (second === "prepare")
      return await commandBuildPrepare(commandContext, parsed);
    if (second === "open-pr")
      return await commandBuildOpenPr(commandContext, parsed);
  }
  if (group === "review") {
    if (second === "prepare")
      return await commandReviewPrepare(commandContext, parsed);
    if (/^[1-9]\d*$/.test(second ?? "")) {
      setOption(parsed, "pr", second);
      if (third !== undefined) setOption(parsed, "namespace", third);
      return parsed.options.has("verdict")
        ? await commandReviewPost(commandContext, parsed)
        : await commandReviewScope(commandContext, parsed);
    }
    if (second === "scope")
      return await commandReviewScope(commandContext, parsed);
    if (second === "post")
      return await commandReviewPost(commandContext, parsed);
    if (second === "check")
      return await commandReviewCheck(commandContext, parsed);
  }
  if (group === "heal-ci") {
    if (/^[1-9]\d*$/.test(second ?? "")) {
      setOption(parsed, "pr", second);
      return parsed.options.has("run-id")
        ? await commandHealRerun(commandContext, parsed)
        : await commandHealInspect(commandContext, parsed);
    }
    if (second === "inspect")
      return await commandHealInspect(commandContext, parsed);
    if (second === "rerun")
      return await commandHealRerun(commandContext, parsed);
  }
  if (group === "ship") {
    if (/^[1-9]\d*$/.test(second ?? "")) {
      setOption(parsed, "pr", second);
      return await commandShipEnqueue(commandContext, parsed);
    }
    if (second === "check")
      return await commandShipCheck(commandContext, parsed);
    if (second === "enqueue")
      return await commandShipEnqueue(commandContext, parsed);
  }
  if (group === "deploy" && (second === "check" || second === "record"))
    return await commandDeploy(commandContext, parsed, second);
  if (group === "release" && (second === "authorize" || second === "check"))
    return await commandRelease(commandContext, parsed, second);
  if (group === "status") {
    setOption(parsed, "number", second);
    return await commandStatus(commandContext, parsed);
  }
  if (group === "operate") {
    if (second === "bind" && third === undefined)
      return await commandOperateBind(commandContext, parsed);
    if (second === "next-state") {
      setOption(parsed, "number", third);
    } else {
      setOption(parsed, "number", second);
    }
    return await commandOperate(commandContext, parsed);
  }
  throw new OutcomeError(
    "INVALID_INPUT",
    `Unknown command: ${[group, second].filter(Boolean).join(" ")}`,
  );
}

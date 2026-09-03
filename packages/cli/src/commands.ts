import { randomUUID } from "node:crypto";
import { access, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  BuildRecordSchema,
  CiRerunSchema,
  DeploymentRecordSchema,
  EpicApprovalSchema,
  EpicPlanSchema,
  PlanVerdictSchema,
  ReleaseAuthorizationSchema,
  ReviewVerdictSchema,
  VerificationEvidenceSchema,
  decodeArtifact,
  digest,
  encodeArtifact,
  evidenceDigest,
  stableJson,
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
  systemClock,
  type Clock,
} from "./claims.js";
import {
  commandBoard,
  commandConfigUser,
  commandDecide,
  commandHandoff,
  type BoardAccess,
  type OrchestratorGitHub,
} from "./orchestrator.js";
import {
  configToYaml,
  createDefaultConfig,
  loadConfig,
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
  routeState,
  stateFromLabels,
  type LifecycleState,
} from "./lifecycle.js";
import { matchesAny } from "./pattern.js";
import { bundledDocs, readBundledDoc, type BundledDoc } from "./bundled.js";
import { mergeProjectAgents, renderProjectAgents } from "./project-agents.js";
import {
  classifyProbe,
  readProtection,
  readRulesets,
  summariseEnforcement,
  type BranchProtection,
  type EnforcementReport,
  type RulesetSummary,
} from "./enforcement.js";
import { absent, present, unreadable, type Reading } from "./reading.js";
import { classifyTier, type TierDecision } from "./tier.js";
import { loadPlan, validatePlan } from "./plan.js";
import {
  resolveDefaultPolicy,
  resolvePullRequestBasePolicy,
  type TrustedPolicy,
} from "./policy.js";
import { OutcomeError, success, type Outcome } from "./outcome.js";
import type { ProcessRunner } from "./process.js";

export interface CommandEnvironment {
  cwd: string;
  runner: ProcessRunner;
  clock?: Clock;
}

interface CommandContext extends CommandEnvironment {
  git: GitAdapter;
  clock: Clock;
}

interface ReviewScope {
  policy: TrustedPolicy;
  pr: GitHubPullRequest;
  files: string[];
  tier: TierDecision;
  namespaces: string[];
  requiredNamespaces: string[];
  controlPlane: boolean;
  highRisk: boolean;
}

interface VerifiedBuild {
  build: ReturnType<typeof BuildRecordSchema.parse>;
  evidence: VerificationEvidence;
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
  const applicable = policy.config.reviews.namespaces.filter((namespace) =>
    files.some((file) => matchesAny(namespace.paths, file)),
  );
  if (applicable.length === 0) {
    throw new OutcomeError(
      "BLOCKED",
      "No trusted review namespace covers the immutable diff",
    );
  }
  const controlPlane = files.some((file) =>
    matchesAny(policy.config.controlPlanePaths, file),
  );
  const highRisk = files.some((file) =>
    matchesAny(policy.config.highRiskPaths, file),
  );
  const namespaces = applicable.map((namespace) => namespace.name);
  const required = applicable
    .filter((namespace) => namespace.required)
    .map((namespace) => namespace.name);
  const tierConfig = policy.config.trivialTier;
  const tier = classifyTier({
    enabled: tierConfig.enabled,
    namespace: tierConfig.namespace,
    applicable: namespaces,
    files,
    // Absent counts force the full tier rather than defaulting to zero, which
    // would read an unreadable diff as the smallest possible one.
    changedLines:
      pr.additions === undefined || pr.deletions === undefined
        ? undefined
        : pr.additions + pr.deletions,
    maxFiles: tierConfig.maxFiles,
    maxLines: tierConfig.maxLines,
    controlPlane,
    highRisk,
    neverTrivial: tierConfig.neverTrivial,
  });
  return {
    policy,
    pr,
    files,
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
  const names = parsed.data.commands.map((command) => command.name);
  if (new Set(names).size !== names.length) {
    throw new OutcomeError(
      "MALFORMED",
      "Verification evidence contains duplicate command names",
    );
  }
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
  const expected = requiredCommands(policy.config, files);
  if (evidence.commands.length !== expected.length) {
    throw new OutcomeError(
      "BLOCKED",
      "Verification evidence has missing or extra commands",
      {
        expected: expected.map((command) => command.name),
        actual: evidence.commands.map((command) => command.name),
      },
    );
  }
  for (let index = 0; index < expected.length; index += 1) {
    const actual = evidence.commands[index]!;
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

async function postCommentRecover(
  githubAdapter: GitHubAdapter,
  number: number,
  body: string,
  actor: string,
): Promise<GitHubComment> {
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
): Promise<VerifiedBuild> {
  const comments = await githubAdapter.listIssueComments(scope.pr.number);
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
      artifact.laneNonce === build.laneNonce &&
      artifact.tokenNonce === build.claimTokenNonce &&
      artifact.policySha === scope.policy.commitSha &&
      artifact.configDigest === scope.policy.configDigest,
  );
  if (historicalClaims.length !== 1) {
    throw new OutcomeError(
      "BLOCKED",
      "Build identity lacks exactly one trusted historical claim",
    );
  }
  const current = trustedArtifacts(
    comments,
    "verification",
    scope.policy.config.roles.builders,
  ).filter(({ comment, artifact }) => {
    const evidence = artifact;
    return (
      evidence.sha === scope.pr.headSha &&
      evidence.actor === comment.author &&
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
  return { build, evidence, evidenceComment: current[0]!.comment };
}

function latestChecks(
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
  return success("Repository inspected for onboarding", {
    inspection,
    proposedConfig,
    // Proposed for the SAME human approval as the adapter. It points at the
    // pipeline's contract rather than copying it, so the rules cannot drift
    // per project.
    proposedAgents: {
      path: path.resolve(commandContext.cwd, "AGENTS.md"),
      text: renderProjectAgents(proposedConfig),
    },
  });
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

  const mergeQueue: Reading<boolean> =
    rulesets.state === "present"
      ? present(rulesets.value.mergeQueue)
      : rulesets.state === "absent"
        ? absent(rulesets.reason)
        : unreadable(rulesets.reason);

  const partial = {
    repository: githubAdapter.repository,
    defaultBranch,
    branchProtection,
    rulesets,
    codeownersFile,
    codeownersEnforced,
    mergeQueue,
  };
  return { ...partial, summary: summariseEnforcement(partial) };
}

async function commandDoctor(
  commandContext: CommandContext,
  parsed: ParsedArguments,
): Promise<Outcome> {
  rejectUnknownOptions(parsed, ["config", "allow-dirty"]);
  const loaded = await localConfig(commandContext, parsed);
  const githubAdapter = await github(commandContext);
  await githubAdapter.authStatus();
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
  return success("Repository doctor checks passed", {
    root: await commandContext.git.root(),
    clean,
    repository: githubAdapter.repository,
    trustedPolicySha: policy.commitSha,
    trustedConfigDigest: policy.configDigest,
    // What the PLATFORM enforces, separate from what the pipeline enforces.
    // A pipeline gate holding is not evidence that a branch is guarded.
    enforcement,
  });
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
    body: `## Report\n\n${body}\n\n_Reported through agent-pipeline v0.1._`,
    labels: ["status:needs-triage"],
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
    currentState: stateFromLabels(issue.labels),
    policySha: policy.commitSha,
  });
}

async function commandTriageApply(
  commandContext: CommandContext,
  parsed: ParsedArguments,
): Promise<Outcome> {
  rejectUnknownOptions(parsed, ["issue", "state", "dry-run"]);
  const issueNumber = integerOption(parsed, "issue");
  const next = requiredOption(parsed, "state") as LifecycleState;
  if (!(lifecycleStates as readonly string[]).includes(next)) {
    throw new OutcomeError("INVALID_INPUT", `Unknown lifecycle state: ${next}`);
  }
  const githubAdapter = await github(commandContext);
  const [policy, actor, issue] = await Promise.all([
    resolveDefaultPolicy(githubAdapter),
    githubAdapter.currentActor(),
    githubAdapter.getIssue(issueNumber),
  ]);
  requireRole(actor, policy.config.roles.triagers, "triager");
  const current = stateFromLabels(issue.labels);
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
    `status:${next}`,
  );
  return success("Triage transition completed", {
    issue: issueNumber,
    from: current,
    to: next,
    labels: readBack.labels,
  });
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

async function commandPlanEpicPropose(
  commandContext: CommandContext,
  parsed: ParsedArguments,
): Promise<Outcome> {
  rejectUnknownOptions(parsed, ["issue", "file", "dry-run"]);
  const issueNumber = integerOption(parsed, "issue");
  const plan = await loadPlan(
    path.resolve(commandContext.cwd, requiredOption(parsed, "file")),
  );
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
    ({ artifact }) =>
      artifact.epic === issueNumber && artifact.planDigest === planDigest,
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
  const plans = trustedArtifacts(
    comments,
    "epic-plan",
    policy.config.roles.planners,
  ).filter(
    ({ artifact }) =>
      artifact.epic === issueNumber && artifact.policySha === policy.commitSha,
  );
  if (plans.length === 0) {
    throw new OutcomeError("BLOCKED", "No trusted epic plan exists");
  }
  const latestPlan = plans.at(-1)!;
  if (latestPlan.artifact.planner === actor) {
    throw new OutcomeError("UNAUTHORIZED", "Planner cannot check its own plan");
  }
  const approvals = trustedArtifacts(
    comments,
    "epic-approval",
    policy.config.github.humanApprovers,
  ).filter(
    ({ artifact, comment }) =>
      artifact.approver === comment.author &&
      artifact.epic === issueNumber &&
      artifact.planDigest === latestPlan.artifact.planDigest,
  );
  const latestApproval = approvals.at(-1)?.artifact;
  if (latestApproval?.decision !== "approve") {
    throw new OutcomeError("BLOCKED", "Latest plan lacks human approval");
  }
  const plan = validatePlan(latestPlan.artifact.plan);
  if (digest(stableJson(plan)) !== latestPlan.artifact.planDigest) {
    throw new OutcomeError("MALFORMED", "Plan content digest is invalid");
  }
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
  return success("Epic plan validated", { artifact });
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
  const policy =
    prNumber === undefined
      ? await resolveDefaultPolicy(githubAdapter)
      : await resolvePullRequestBasePolicy(
          githubAdapter,
          await githubAdapter.getPullRequest(prNumber),
        );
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
    return success("Claim status inspected", {
      issue: issueNumber,
      winner: live[0],
      contenders: live.slice(1),
      lapsed: claimState.lapsed,
      abandoned: live.length === 0 && claimState.lapsed.length > 0,
      policySha: policy.commitSha,
    });
  }
  const actor = await githubAdapter.currentActor();
  requireRole(actor, policy.config.roles.builders, "builder");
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
    return success("Claim acquisition is idempotently satisfied", {
      issue: issueNumber,
      claim: own,
      idempotent: true,
    });
  }
  if (action === "release") {
    if (own === undefined) {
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
    if (prNumber === undefined) {
      await assertPolicyCurrent(githubAdapter, policy);
    }
    if (booleanOption(parsed, "dry-run")) {
      return planned("Claim release", { release });
    }
    await postCommentRecover(
      githubAdapter,
      issueNumber,
      encodeArtifact("claim", release),
      actor,
    );
    const readBack = resolveLiveClaims(
      await githubAdapter.listIssueComments(issueNumber),
      issueNumber,
      policy.config,
      policy.commitSha,
      policy.configDigest,
      commandContext.clock.now(),
    );
    if (readBack.some((claim) => claim.tokenNonce === own.tokenNonce)) {
      throw new OutcomeError("UNKNOWN", "Claim release failed read-back");
    }
    if (prNumber === undefined) {
      await assertPolicyCurrent(githubAdapter, policy);
      await githubAdapter.transitionStatusLabel(
        issueNumber,
        issue.labels,
        "status:ready-for-agent",
      );
    }
    return success("Claim released", { issue: issueNumber, release });
  }
  if (action === "renew") {
    // A renewal re-posts an `acquire` under the SAME token and lane nonce with a
    // later window, which the claim fold already treats as superseding the
    // earlier record. So renewal needs no new artifact action: the point is that
    // a builder still working can keep its claim rather than letting the window
    // lapse and inviting a sibling to acquire the same issue.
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
    const renewal = {
      version: 2 as const,
      kind: "claim" as const,
      action: "acquire" as const,
      issue: issueNumber,
      actor,
      laneNonce,
      tokenNonce: own.tokenNonce,
      createdAt: now.toISOString(),
      expiresAt: new Date(
        now.getTime() + policy.config.issuePolicy.claimTtlSeconds * 1_000,
      ).toISOString(),
      policySha: policy.commitSha,
      configDigest: policy.configDigest,
    };
    if (prNumber === undefined) {
      await assertPolicyCurrent(githubAdapter, policy);
    }
    if (booleanOption(parsed, "dry-run")) {
      return planned("Claim renewal", { renewal });
    }
    await postCommentRecover(
      githubAdapter,
      issueNumber,
      encodeArtifact("claim", renewal),
      actor,
    );
    const renewed = resolveLiveClaims(
      await githubAdapter.listIssueComments(issueNumber),
      issueNumber,
      policy.config,
      policy.commitSha,
      policy.configDigest,
      commandContext.clock.now(),
    ).find((claim) => claim.tokenNonce === own.tokenNonce);
    if (renewed === undefined) {
      throw new OutcomeError("UNKNOWN", "Claim renewal failed read-back");
    }
    if (Date.parse(renewed.expiresAt) <= Date.parse(own.expiresAt)) {
      throw new OutcomeError(
        "UNKNOWN",
        "Claim renewal did not extend the claim window",
        { before: own.expiresAt, after: renewed.expiresAt },
      );
    }
    return success("Claim renewed", { issue: issueNumber, claim: renewed });
  }
  if (
    prNumber === undefined &&
    stateFromLabels(issue.labels) !== "ready-for-agent" &&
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
  if (prNumber === undefined) {
    await assertPolicyCurrent(githubAdapter, policy);
  }
  if (booleanOption(parsed, "dry-run")) {
    return planned("Claim acquisition", { acquire });
  }
  await postCommentRecover(
    githubAdapter,
    issueNumber,
    encodeArtifact("claim", acquire),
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
      encodeArtifact("claim", cleanup),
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
): Promise<{
  policy: TrustedPolicy;
  github: GitHubAdapter;
  issue: GitHubIssue;
  actor: string;
  sha: string;
  branch: string;
  claim: ReturnType<typeof resolveLiveClaims>[number];
}> {
  await commandContext.git.assertClean();
  const githubAdapter = await github(commandContext);
  const policy =
    prNumber === undefined
      ? await resolveDefaultPolicy(githubAdapter)
      : await resolvePullRequestBasePolicy(
          githubAdapter,
          await githubAdapter.getPullRequest(prNumber),
        );
  const [actor, issue, comments] = await Promise.all([
    githubAdapter.currentActor(),
    githubAdapter.getIssue(issueNumber),
    githubAdapter.listIssueComments(issueNumber),
  ]);
  requireRole(actor, policy.config.roles.builders, "builder");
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
  if (stateFromLabels(issue.labels) !== "claimed") {
    throw new OutcomeError("BLOCKED", "Issue status is not claimed");
  }
  const sha = await commandContext.git.headSha();
  if (!(await commandContext.git.isAncestor(policy.commitSha, sha))) {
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
  };
}

async function commandBuildPrepare(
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
  return success("Build preparation checks passed", {
    issue: ready.issue.number,
    actor: ready.actor,
    branch: ready.branch,
    sha: ready.sha,
    policySha: ready.policy.commitSha,
    configDigest: ready.policy.configDigest,
    untrustedContract: {
      title: ready.issue.title,
      body: ready.issue.body,
    },
  });
}

async function commandVerifyCommands(
  commandContext: CommandContext,
  parsed: ParsedArguments,
): Promise<Outcome> {
  rejectUnknownOptions(parsed, ["issue", "lane-nonce", "pr", "name", "output"]);
  const issueNumber = integerOption(parsed, "issue");
  const ready = await assertBuildReady(
    commandContext,
    issueNumber,
    requiredOption(parsed, "lane-nonce"),
    option(parsed, "pr") === undefined
      ? undefined
      : integerOption(parsed, "pr"),
  );
  const files = await commandContext.git.changedFiles(
    ready.policy.commitSha,
    ready.sha,
  );
  const selected = listOption(parsed, "name");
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
      timeoutMs: command.timeoutSeconds * 1_000,
      maxOutputBytes: 8 * 1024 * 1024,
    });
    if (result.timedOut || result.exitCode !== 0) {
      throw new OutcomeError(
        "COMMAND_FAILED",
        `Verification command failed: ${command.name}`,
        {
          exitCode: result.exitCode,
          timedOut: result.timedOut,
          outputDigest: digest(`${result.stdout}\0${result.stderr}`),
        },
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
  const unsigned = {
    version: 2 as const,
    kind: "verification" as const,
    sha: ready.sha,
    issue: issueNumber,
    actor: ready.actor,
    role: "builder" as const,
    policySha: ready.policy.commitSha,
    configDigest: ready.policy.configDigest,
    commands: results,
    createdAt: commandContext.clock.now().toISOString(),
  };
  const evidence = VerificationEvidenceSchema.parse({
    ...unsigned,
    digest: evidenceDigest(unsigned),
  });
  const output = option(parsed, "output");
  if (output !== undefined) {
    await writeFile(
      path.resolve(commandContext.cwd, output),
      `${JSON.stringify(evidence, null, 2)}\n`,
      { encoding: "utf8", mode: 0o600 },
    );
  }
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

async function commandVerifyWrite(
  commandContext: CommandContext,
  parsed: ParsedArguments,
): Promise<Outcome> {
  rejectUnknownOptions(parsed, ["pr", "evidence", "lane-nonce", "dry-run"]);
  const prNumber = integerOption(parsed, "pr");
  const evidence = await readEvidenceFile(commandContext, parsed);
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
  const existingComments = await githubAdapter.listIssueComments(prNumber);
  const existingBuilds = trustedArtifacts(
    existingComments,
    "build-record",
    scope.policy.config.roles.builders,
  ).filter(({ artifact }) => artifact.sha === evidence.sha);
  const existingEvidence = trustedArtifacts(
    existingComments,
    "verification",
    scope.policy.config.roles.builders,
  ).filter(({ artifact }) => artifact.sha === evidence.sha);
  if (
    existingBuilds.length === 1 &&
    existingEvidence.length === 1 &&
    existingBuilds[0]!.artifact.evidenceDigest === evidence.digest &&
    existingEvidence[0]!.artifact.digest === evidence.digest
  ) {
    return success("Verification evidence is idempotently recorded", {
      pr: prNumber,
      sha: evidence.sha,
      evidenceDigest: evidence.digest,
      idempotent: true,
    });
  }
  if (existingBuilds.length > 0 || existingEvidence.length > 0) {
    throw new OutcomeError(
      "CONFLICT",
      "Current head has partial or conflicting build evidence",
    );
  }
  if (booleanOption(parsed, "dry-run")) {
    return planned("Verification evidence post", {
      pr: prNumber,
      evidenceDigest: evidence.digest,
      sha: evidence.sha,
      build,
    });
  }
  await postCommentRecover(
    githubAdapter,
    prNumber,
    encodeArtifact("build-record", build),
    actor,
  );
  const body = encodeArtifact("verification", evidence);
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
  return success("Verification evidence posted", {
    pr: prNumber,
    sha: evidence.sha,
    evidenceDigest: evidence.digest,
    commentId: comment.id,
  });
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
  const ready = await assertBuildReady(commandContext, issueNumber, laneNonce);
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
  const request = {
    head: ready.branch,
    base: ready.policy.refName,
    title: requiredOption(parsed, "title"),
    body: `${requiredOption(parsed, "body")}\n\n## Deviations\n\n${requiredOption(parsed, "deviations")}\n\nCloses #${issueNumber}\n\n${encodeArtifact("build-record", build)}`,
    draft: booleanOption(parsed, "draft"),
  };
  await assertPolicyCurrent(ready.github, ready.policy);
  if (booleanOption(parsed, "dry-run")) {
    return planned("Pull request creation and evidence post", {
      request,
      build,
      evidenceDigest: evidence.digest,
    });
  }
  const pr = await ready.github.createPullRequest(request);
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
  await postCommentRecover(
    ready.github,
    pr.number,
    encodeArtifact("build-record", build),
    ready.actor,
  );
  await postCommentRecover(
    ready.github,
    pr.number,
    encodeArtifact("verification", evidence),
    ready.actor,
  );
  const live = await ready.github.getPullRequest(pr.number);
  if (live.headSha !== ready.sha) {
    throw new OutcomeError("STALE", "Pull request head moved during creation");
  }
  return success("Pull request opened with verified evidence", {
    pr: live.number,
    url: live.url,
    sha: live.headSha,
    evidenceDigest: evidence.digest,
  });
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
  const match = /^##\s+Deviations\s*$/m.exec(body);
  if (match?.index === undefined) return undefined;
  const rest = body.slice(match.index + match[0].length);
  const next = /^##\s+/m.exec(rest);
  const section = (next?.index === undefined ? rest : rest.slice(0, next.index))
    // The closing reference and the build-record marker follow the section and
    // are not part of the disclosure.
    .replace(/^\s*Closes #\d+\s*$/m, "")
    .replace(/<!-- agent-pipeline:[\s\S]*$/, "")
    .trim();
  return section === "" ? undefined : section;
}

async function commandReviewScope(
  commandContext: CommandContext,
  parsed: ParsedArguments,
): Promise<Outcome> {
  rejectUnknownOptions(parsed, ["pr", "namespace"]);
  const githubAdapter = await github(commandContext);
  const scope = await reviewScope(githubAdapter, integerOption(parsed, "pr"));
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
  const verified = await verifiedBuild(githubAdapter, scope);
  const pushers = await githubAdapter.listPullRequestCommitActors(
    scope.pr.number,
  );
  const trivial = scope.tier.tier === "trivial";
  // A trivial reviewer only ever acts on the one required namespace, so the
  // other applicable namespaces are dead weight in its context. The PR body is
  // free-form narrative a reduced review does not need to carry; the title
  // still says what the change claims to be. Nothing a gate reads is trimmed:
  // headSha, baseSha, policySha, configDigest, requiredNamespaces,
  // evidenceDigest and disallowedReviewers are unchanged either way.
  const namespaces =
    requestedNamespace !== undefined
      ? [requestedNamespace]
      : trivial
        ? scope.requiredNamespaces
        : scope.namespaces;
  return success("Immutable review scope loaded", {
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
    evidenceDigest: verified.evidence.digest,
    disallowedReviewers: [
      ...new Set([
        scope.pr.author,
        verified.build.claimant,
        verified.build.builder,
        verified.evidence.actor,
        verified.evidenceComment.author,
        ...pushers,
      ]),
    ],
    // The body's narrative is dropped on the trivial tier, but its
    // `## Deviations` section is carried through: that section is the builder
    // disclosing it departed from the issue contract, and a review that cannot
    // see it is a weaker gate rather than a cheaper one.
    untrusted: trivial
      ? {
          title: scope.pr.title,
          ...(deviationsFrom(scope.pr.body) === undefined
            ? {}
            : { deviations: deviationsFrom(scope.pr.body) }),
        }
      : { title: scope.pr.title, body: scope.pr.body },
  });
}

async function commandReviewPost(
  commandContext: CommandContext,
  parsed: ParsedArguments,
): Promise<Outcome> {
  rejectUnknownOptions(parsed, [
    "pr",
    "sha",
    "namespace",
    "verdict",
    "summary",
    "dry-run",
  ]);
  const prNumber = integerOption(parsed, "pr");
  const expectedSha = requiredSha(requiredOption(parsed, "sha"));
  const githubAdapter = await github(commandContext);
  const scope = await reviewScope(githubAdapter, prNumber);
  if (scope.pr.headSha !== expectedSha) {
    throw new OutcomeError("STALE", "Pull request head changed");
  }
  const verified = await verifiedBuild(githubAdapter, scope);
  const [actor, pushers] = await Promise.all([
    githubAdapter.currentActor(),
    githubAdapter.listPullRequestCommitActors(prNumber),
  ]);
  requireRole(actor, scope.policy.config.roles.reviewers, "reviewer");
  const disallowed = new Set([
    scope.pr.author,
    verified.build.claimant,
    verified.build.builder,
    verified.evidence.actor,
    verified.evidenceComment.author,
    ...pushers,
  ]);
  if (disallowed.has(actor)) {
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
  const parsedVerdict = ReviewVerdictSchema.safeParse({
    version: 2,
    kind: "review-verdict",
    sha: expectedSha,
    actor,
    role: "reviewer",
    policySha: scope.policy.commitSha,
    configDigest: scope.policy.configDigest,
    namespace,
    verdict: requiredOption(parsed, "verdict"),
    summary: requiredOption(parsed, "summary"),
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
  const markers = trustedArtifacts(
    comments,
    "ci-rerun",
    scope.policy.config.roles.ciHealers,
  ).filter(
    ({ artifact }) =>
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
  if (completed.size >= scope.policy.config.ciHealing.maxReruns) {
    throw new OutcomeError(
      "BLOCKED",
      "GitHub-authoritative rerun budget is exhausted",
    );
  }
  const tokenNonce = randomUUID();
  const requested = CiRerunSchema.parse({
    version: 1,
    kind: "ci-rerun",
    action: "requested",
    pr: prNumber,
    sha: scope.pr.headSha,
    runId,
    actor,
    tokenNonce,
    attempt: completed.size + 1,
    policySha: scope.policy.commitSha,
    createdAt: commandContext.clock.now().toISOString(),
  });
  if (booleanOption(parsed, "dry-run")) {
    return planned("CI rerun", { requested });
  }
  await postCommentRecover(
    githubAdapter,
    prNumber,
    encodeArtifact("ci-rerun", requested),
    actor,
  );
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
        artifact.runId === runId &&
        artifact.attempt === requested.attempt,
    )
    .sort(
      (left, right) =>
        left.comment.createdAt.localeCompare(right.comment.createdAt) ||
        left.comment.id - right.comment.id,
    );
  if (candidates[0]?.artifact.tokenNonce !== tokenNonce) {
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
  const run = await githubAdapter.rerunWorkflow(runId, scope.pr.headSha);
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
  verified: VerifiedBuild;
  data: Record<string, unknown>;
}> {
  const scope = await reviewScope(githubAdapter, prNumber);
  if (scope.pr.state.toLowerCase() !== "open" || scope.pr.isDraft) {
    throw new OutcomeError(
      "BLOCKED",
      "Pull request must be open and non-draft",
    );
  }
  const verified = await verifiedBuild(githubAdapter, scope);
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
  const verdicts = trustedArtifacts(
    comments,
    "review-verdict",
    scope.policy.config.roles.reviewers,
  ).filter(
    ({ artifact, comment }) =>
      artifact.actor === comment.author &&
      artifact.sha === scope.pr.headSha &&
      artifact.policySha === scope.policy.commitSha &&
      artifact.configDigest === scope.policy.configDigest,
  );
  const latest = new Map<string, (typeof verdicts)[number]>();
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
  const pushers = await githubAdapter.listPullRequestCommitActors(prNumber);
  const disallowed = new Set([
    scope.pr.author,
    verified.build.claimant,
    verified.build.builder,
    verified.evidence.actor,
    verified.evidenceComment.author,
    ...pushers,
  ]);
  const missingVerdicts = scope.requiredNamespaces.filter((namespace) => {
    const verdict = latest.get(namespace);
    return (
      verdict?.artifact.verdict !== "approve" ||
      disallowed.has(verdict.comment.author)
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
      );
    }
  }
  return {
    scope,
    verified,
    data: {
      pr: prNumber,
      sha: scope.pr.headSha,
      policySha: scope.policy.commitSha,
      configDigest: scope.policy.configDigest,
      checks: requiredChecks,
      namespaces: scope.requiredNamespaces,
      evidenceDigest: verified.evidence.digest,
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

async function commandShipEnqueue(
  commandContext: CommandContext,
  parsed: ParsedArguments,
): Promise<Outcome> {
  rejectUnknownOptions(parsed, ["pr", "sha", "dry-run"]);
  const prNumber = integerOption(parsed, "pr");
  const githubAdapter = await github(commandContext);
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
      requireQueue: verified.scope.policy.config.merge.requireQueue,
    });
  }
  const after = await githubAdapter.mergeWithExpectedHead(
    prNumber,
    verified.scope.policy.config.merge.strategy,
    verified.scope.pr.headSha,
    verified.scope.policy.config.merge.requireQueue,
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
    merged ||
    queue.queued ||
    (!verified.scope.policy.config.merge.requireQueue &&
      after.autoMergeEnabled);
  if (!accepted) {
    throw new OutcomeError(
      "UNKNOWN",
      "Merge command did not produce a verified merge, queue, or auto-merge state",
      { state: after.state, queue, autoMerge: after.autoMergeEnabled },
    );
  }
  return success("Protected merge state verified", {
    ...verified.data,
    merged,
    queue,
    autoMergeEnabled: after.autoMergeEnabled,
    mergeCommitSha: after.mergeCommitSha,
  });
}

async function commandDeploy(
  commandContext: CommandContext,
  parsed: ParsedArguments,
  action: "check" | "record",
): Promise<Outcome> {
  rejectUnknownOptions(parsed, [
    "pr",
    "environment",
    "status",
    "evidence",
    "dry-run",
  ]);
  const prNumber = integerOption(parsed, "pr");
  const githubAdapter = await github(commandContext);
  const scope = await reviewScope(githubAdapter, prNumber);
  const comments = await githubAdapter.listIssueComments(prNumber);
  if (action === "check") {
    const records = trustedArtifacts(
      comments,
      "deployment",
      scope.policy.config.roles.deployers,
    ).filter(
      ({ artifact, comment }) =>
        artifact.actor === comment.author &&
        artifact.sha === scope.pr.headSha &&
        artifact.pr === prNumber,
    );
    return success("Deployment state inspected", {
      pr: prNumber,
      sha: scope.pr.headSha,
      deployments: records.map(({ artifact }) => artifact),
    });
  }
  const actor = await githubAdapter.currentActor();
  requireRole(actor, scope.policy.config.roles.deployers, "deployer");
  const evidence = listOption(parsed, "evidence");
  const missing = scope.policy.config.deployment.healthChecks.filter(
    (check) => !evidence.includes(check),
  );
  if (missing.length > 0) {
    throw new OutcomeError(
      "BLOCKED",
      "Deployment health evidence is incomplete",
      {
        missing,
      },
    );
  }
  const deploymentStatus = requiredOption(parsed, "status");
  if (deploymentStatus !== "healthy" && deploymentStatus !== "failed") {
    throw new OutcomeError("INVALID_INPUT", "Deployment status is invalid");
  }
  const artifact = DeploymentRecordSchema.parse({
    version: 1,
    kind: "deployment",
    pr: prNumber,
    sha: scope.pr.headSha,
    actor,
    environment: requiredOption(parsed, "environment"),
    status: deploymentStatus,
    evidence,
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
  rejectUnknownOptions(parsed, ["pr", "decision", "dry-run"]);
  const prNumber = integerOption(parsed, "pr");
  const githubAdapter = await github(commandContext);
  const scope = await reviewScope(githubAdapter, prNumber);
  const comments = await githubAdapter.listIssueComments(prNumber);
  const records = trustedArtifacts(
    comments,
    "release-authorization",
    scope.policy.config.github.humanApprovers,
  ).filter(
    ({ artifact, comment }) =>
      artifact.actor === comment.author &&
      artifact.pr === prNumber &&
      artifact.sha === scope.pr.headSha,
  );
  if (action === "check") {
    const latest = records.at(-1)?.artifact;
    if (
      scope.policy.config.release.requireHumanAuthorization &&
      latest?.decision !== "authorize"
    ) {
      throw new OutcomeError("BLOCKED", "Production release is not authorized");
    }
    return success("Release authorization state inspected", { latest });
  }
  const actor = await githubAdapter.currentActor();
  if (!scope.policy.config.github.humanApprovers.includes(actor)) {
    throw new OutcomeError("UNAUTHORIZED", "Actor cannot authorize release");
  }
  const decision = option(parsed, "decision", "authorize");
  if (decision !== "authorize" && decision !== "revoke") {
    throw new OutcomeError("INVALID_INPUT", "Release decision is invalid");
  }
  const artifact = ReleaseAuthorizationSchema.parse({
    version: 1,
    kind: "release-authorization",
    pr: prNumber,
    sha: scope.pr.headSha,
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
            state: stateFromLabels(resource.labels),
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
    return success("Pull request status inspected", {
      kind: "pull-request",
      number: pr.number,
      state: pr.state,
      headSha: pr.headSha,
      baseSha: pr.baseSha,
      next: pr.state.toLowerCase() === "open" ? "review" : "stop",
    });
  }
  const state = stateFromLabels(resource.labels);
  return success("Issue status inspected", {
    kind: "issue",
    number: resource.number,
    state,
    allowed: allowedTransitions(state),
  });
}

async function commandOperate(
  commandContext: CommandContext,
  parsed: ParsedArguments,
): Promise<Outcome> {
  rejectUnknownOptions(parsed, ["issue", "pr", "number"]);
  const issue = option(parsed, "issue");
  const pr = option(parsed, "pr");
  const number = option(parsed, "number");
  if (issue === undefined && pr === undefined && number === undefined) {
    const githubAdapter = await github(commandContext);
    const policy = await resolveDefaultPolicy(githubAdapter);
    const resources = await githubAdapter.listOpenIssueResources();
    return success("Next operations calculated", {
      policySha: policy.commitSha,
      lanes: resources.map((resource) => {
        if (resource.isPullRequest) {
          return {
            kind: "pull-request",
            number: resource.number,
            next: "review",
          };
        }
        const state = stateFromLabels(resource.labels);
        const route = routeState(state);
        return {
          kind: "issue",
          number: resource.number,
          current: state,
          allowed: allowedTransitions(state),
          next: route.kind === "role" ? route.role : null,
          stop: route.kind === "stop" ? route.reason : null,
        };
      }),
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
      const state = stateFromLabels(resource.labels);
      const route = routeState(state);
      return success("Next issue operation calculated", {
        issue: resource.number,
        current: state,
        allowed: allowedTransitions(state),
        // An issue answers with a role too, so a driver never has to map a
        // state name onto an actor itself.
        next: route.kind === "role" ? route.role : null,
        stop: route.kind === "stop" ? route.reason : null,
      });
    }
    parsed.options.set("pr", [value]);
  }
  const prNumber = integerOption(parsed, "pr");
  const githubAdapter = await github(commandContext);
  const scope = await reviewScope(githubAdapter, prNumber);
  const ci = await inspectCi(githubAdapter, scope);
  if (ci.classification === "pending") {
    return success("Next PR operation calculated", { next: "wait", ci });
  }
  if (ci.classification === "rerunnable") {
    return success("Next PR operation calculated", { next: "heal-ci", ci });
  }
  if (ci.classification === "builder") {
    return success("Next PR operation calculated", {
      next: "build-repair",
      ci,
    });
  }
  try {
    const ship = await verifyShip(githubAdapter, prNumber);
    return success("Next PR operation calculated", {
      next: "ship",
      ship: ship.data,
    });
  } catch (error) {
    if (error instanceof OutcomeError && error.outcome.code === "BLOCKED") {
      return success("Next PR operation calculated", {
        next: "review",
        blocked: error.outcome,
      });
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
    return await commandBoard(
      commandContext,
      parsed,
      (repository): Promise<BoardAccess> => {
        const adapter = new GitHubAdapter(
          commandContext.runner,
          repository,
          commandContext.cwd,
        );
        return Promise.resolve({
          adapter,
          policy: () => resolveDefaultPolicy(adapter),
        });
      },
    );
  }
  if (
    group === "decide" &&
    ["next", "record", "list", "show", "scope"].includes(second ?? "")
  ) {
    return await commandDecide(commandContext, parsed, second!);
  }
  if (
    group === "handoff" &&
    ["capture", "seal", "read"].includes(second ?? "")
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
  if (group === "report" && second === undefined)
    return await commandReport(commandContext, parsed);
  if (group === "triage") {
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
    if (second === "approve")
      return await commandPlanEpicApprove(commandContext, parsed);
    if (/^[1-9]\d*$/.test(second ?? "")) setOption(parsed, "issue", second);
    return await commandPlanEpicPropose(commandContext, parsed);
  }
  if (group === "check-epic-plan") {
    if (/^[1-9]\d*$/.test(second ?? "")) setOption(parsed, "issue", second);
    return await commandCheckEpicPlan(commandContext, parsed);
  }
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

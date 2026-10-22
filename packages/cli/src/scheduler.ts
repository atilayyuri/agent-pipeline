import {
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  rmdir,
  unlink,
  writeFile,
} from "node:fs/promises";
import { writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import path from "node:path";
import {
  failureFromUnknown,
  OutcomeError,
  type FailureOutcome,
  type Outcome,
} from "./outcome.js";
import type { ProcessRunner } from "./process.js";
import {
  COPILOT_MIN_AI_CREDITS,
  type ModelSelection,
} from "./runtime-policy.js";
import {
  workerRoles,
  runRuntimeWorker,
  type WorkerRole,
  type RuntimeDependencies,
  type RuntimeName,
  type RuntimeWorkerResult,
} from "./runtime.js";
import { withManagedDirtyResumeScope } from "./managed-dirty-resume.js";
import {
  BuildReviewVerdictSchema,
  type BuildReviewVerdict,
} from "./artifacts.js";
import { GitAdapter } from "./git.js";
import type { RetryStageUpdate } from "./retry-budget.js";
import type { WorkerUsage } from "./usage.js";
import { absent, unreadable } from "./reading.js";
import { retryTransient } from "./transient-retry.js";
import { BuildCiFindingsSchema, type BuildCiFindings } from "./ci-findings.js";
import { rateLimitFromError, retryRateLimitedCleanup } from "./rate-limit.js";

export const maximumConcurrency = 8;
const GIT_DIAGNOSTIC_TAIL_CHARACTERS = 2_048;
// Leave room for the process runner's two-second cancellation escalation.
const CLAIM_RENEWAL_SAFETY_MS = 5_000;

export interface SchedulerOptions {
  issues: readonly number[];
  runtime: RuntimeName;
  concurrency?: number;
  dryRun?: boolean;
  maxSteps?: number;
  timeoutMs?: number;
  workerTimeoutMs?: number;
  maxAiCredits?: number;
  signal?: AbortSignal;
}

export interface AgentStageOptions {
  modelSelection?: ModelSelection;
  role: WorkerRole;
  issue?: number;
  pr?: number;
  namespace?: string;
  runtime: RuntimeName;
  dryRun?: boolean;
  timeoutMs?: number;
  maxAiCredits?: number;
  signal?: AbortSignal;
}

interface LaneRunOptions extends SchedulerOptions {
  modelSelection?: ModelSelection;
  requestedRole?: WorkerRole;
  routePr?: number;
  namespace?: string;
  singleStage?: boolean;
}

export interface SchedulerScope {
  cwd: string;
  role: WorkerRole;
  signal?: AbortSignal;
}

export interface SchedulerDependencies extends RuntimeDependencies {
  cwd: string;
  repo: string;
  execute: (argv: readonly string[], scope: SchedulerScope) => Promise<Outcome>;
  retryStage: (update: RetryStageUpdate) => Promise<void>;
  claimRenewalMs?: number;
  gitRunner?: (role: WorkerRole) => ProcessRunner;
  signal?: AbortSignal;
  // Arms the overall lane deadline and returns its canceller. Defaults to a
  // wall-clock timer; tests replace it to fire at a known lane step.
  laneDeadline?: (expire: () => void, timeoutMs: number) => () => void;
}

function timerDeadline(expire: () => void, timeoutMs: number): () => void {
  const timer = setTimeout(expire, timeoutMs);
  return () => clearTimeout(timer);
}

export interface LaneReport {
  issue: number;
  status: "completed" | "parked" | "dry-run";
  reason: string;
  next: WorkerRole | null;
  steps: number;
  elapsedMs: number;
  workers: RuntimeWorkerResult[];
  worktrees: string[];
  commit?: { before: string; after: string };
  pullRequest?: { number: number; before?: string; after: string };
  claimRelease?: string;
  phase?: "needs-operator" | "waiting";
  resetAt?: string | null;
  error?: { code: string; message: string; data?: unknown };
  observed?: {
    next: WorkerRole | null;
    stop: string | null;
    pr?: number;
    headSha?: string;
  };
}

export interface AgentStageReport {
  role: WorkerRole;
  runtime: RuntimeName;
  issue: number;
  pr?: number;
  namespace?: string;
  execution: "completed" | "failed" | "parked" | "dry-run";
  delivery:
    "not-asserted" | "committed" | "committed-unpushed" | "pull-request";
  elapsedMs: number;
  workerCount: number;
  observation: Omit<LaneReport, "status">;
}

export interface SchedulerReport {
  runtime: RuntimeName;
  concurrency: number;
  requested: number;
  uniqueIssues: number;
  elapsedMs: number;
  workerCount: number;
  lanes: LaneReport[];
}

interface Route {
  issue: number;
  next: WorkerRole | null;
  stop: string | null;
  pr?: number;
  headSha?: string;
  baseSha?: string;
  policySha?: string;
  epic?: number;
  child?: number;
  childBase?: string;
  branch?: string;
  range?: RangeTarget;
  namespace?: string;
  ciBuildRepair: boolean;
  fingerprint: string;
}

interface RangeTarget {
  issue: number;
  branch: string;
  baseSha: string;
  headSha: string;
  contentDigest: string;
}

function decodeRange(value: unknown): RangeTarget | undefined {
  if (value === undefined) return undefined;
  if (
    !object(value) ||
    !positive(value.issue) ||
    typeof value.branch !== "string" ||
    !/^agent-pipeline\/issue-[1-9]\d*-[0-9a-f]{8}$/.test(value.branch) ||
    !sha(value.baseSha) ||
    !sha(value.headSha) ||
    typeof value.contentDigest !== "string" ||
    !/^[0-9a-f]{64}$/.test(value.contentDigest)
  ) {
    throw new OutcomeError("MALFORMED", "Routing returned a malformed range");
  }
  return {
    issue: value.issue,
    branch: value.branch,
    baseSha: value.baseSha,
    headSha: value.headSha,
    contentDigest: value.contentDigest,
  };
}

interface LaneMetadata {
  version: 1;
  repository: string;
  issue: number;
  nonce: string;
  branch: string;
  worktree: string;
  baseSha: string;
  mode?: "build" | "read-only";
}

function matchesLaneMetadata(
  value: unknown,
  repository: string,
  issue: number,
  worktree: string,
): value is LaneMetadata {
  return (
    object(value) &&
    value.version === 1 &&
    value.repository === repository &&
    value.issue === issue &&
    value.worktree === worktree &&
    typeof value.nonce === "string" &&
    /^[0-9a-f-]{36}$/i.test(value.nonce) &&
    value.branch ===
      `agent-pipeline/issue-${issue}-${value.nonce.slice(0, 8)}` &&
    (value.mode === undefined ||
      value.mode === "build" ||
      value.mode === "read-only") &&
    sha(value.baseSha)
  );
}

interface LaneLock {
  version: 1;
  id: string;
  pid: number;
  hostname: string;
  issue: number;
  startedAt: string;
  workerState: "idle" | "active";
}

function processAlive(pid: number, group = false): boolean {
  try {
    process.kill(group ? -pid : pid, 0);
    return true;
  } catch (error) {
    return !(
      error instanceof Error &&
      "code" in error &&
      error.code === "ESRCH"
    );
  }
}

interface RepositoryContext {
  cwd: string;
  directory: string;
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function stringPaths(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.every((file: unknown) => typeof file === "string" && file !== "")
  );
}

function missing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function positive(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function sha(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{40}$/i.test(value);
}

function reason(error: unknown): string {
  return error instanceof OutcomeError ? error.outcome.code : "INTERNAL";
}

function machineryCode(code: string): boolean {
  return [
    "TRANSIENT",
    "GIT_FAILURE",
    "GITHUB_FAILURE",
    "NOT_FOUND",
    "COMMAND_FAILED",
    "TIMEOUT",
    "UNKNOWN",
    "INTERNAL",
  ].includes(code);
}

function machineryOutcome(failure: FailureOutcome): boolean {
  if (failure.retryable || machineryCode(failure.code)) return true;
  return (
    object(failure.data) &&
    object(failure.data.lastRenewalError) &&
    typeof failure.data.lastRenewalError.code === "string" &&
    machineryCode(failure.data.lastRenewalError.code)
  );
}

function checked(outcome: Outcome): unknown {
  if (!outcome.ok) {
    throw new OutcomeError(
      outcome.code,
      outcome.message,
      outcome.data,
      outcome.retryable,
    );
  }
  return outcome.data;
}

function decodeRoute(
  value: unknown,
  issue: number,
  requestedRole?: WorkerRole,
): Route {
  if (!object(value)) {
    throw new OutcomeError("MALFORMED", "Routing returned no state");
  }
  if (
    value.next !== null &&
    !(workerRoles as readonly unknown[]).includes(value.next)
  ) {
    throw new OutcomeError("MALFORMED", "Routing returned an unknown role");
  }
  const target = object(value.target) ? value.target : value;
  const issueNumber = positive(target.issue)
    ? target.issue
    : positive(value.issue)
      ? value.issue
      : target.kind === "issue"
        ? target.number
        : value.issueNumber;
  if (issueNumber !== issue) {
    throw new OutcomeError(
      "MALFORMED",
      "Routing issue identity does not match the lane",
    );
  }
  const pr = positive(value.pr)
    ? value.pr
    : target.kind === "pull-request" && positive(target.number)
      ? target.number
      : undefined;
  const headSha = sha(target.sha)
    ? target.sha
    : sha(value.headSha)
      ? value.headSha
      : undefined;
  const baseSha = sha(value.baseSha) ? value.baseSha : undefined;
  const policySha = sha(value.policySha) ? value.policySha : undefined;
  const epic = positive(target.epic) ? target.epic : undefined;
  const child = positive(target.child) ? target.child : undefined;
  const childBase = sha(target.childBase) ? target.childBase : undefined;
  const branch =
    typeof target.branch === "string" &&
    /^agent-pipeline\/issue-[1-9]\d*-[0-9a-f]{8}$/.test(target.branch)
      ? target.branch
      : undefined;
  const range = decodeRange(target.range);
  const namespace =
    target.namespace === undefined ? value.namespace : target.namespace;
  if (
    namespace !== undefined &&
    (value.next !== "reviewer" ||
      typeof namespace !== "string" ||
      !/^[a-z][a-z0-9-]{0,62}$/.test(namespace))
  ) {
    throw new OutcomeError(
      "MALFORMED",
      "Routing returned an invalid review namespace",
    );
  }
  const ciBuildRepair =
    object(value.ci) &&
    value.ci.classification === "builder" &&
    value.ci.action === "build-repair";
  if (
    (target.epic !== undefined && epic !== issue) ||
    (target.child !== undefined && child === undefined) ||
    (target.childBase !== undefined && childBase === undefined) ||
    (target.branch !== undefined && branch === undefined) ||
    ((child !== undefined || range !== undefined) && epic === undefined) ||
    (range !== undefined && (range.issue !== child || pr !== undefined)) ||
    (childBase !== undefined && child === undefined)
  ) {
    throw new OutcomeError(
      "MALFORMED",
      "Routing returned an invalid epic stage",
    );
  }
  if (
    (value.next === "reviewer" &&
      range === undefined &&
      (pr === undefined || headSha === undefined)) ||
    (["ci-healer", "shipper"].includes(String(value.next)) &&
      (pr === undefined || headSha === undefined)) ||
    (ciBuildRepair &&
      (value.next !== "builder" ||
        pr === undefined ||
        headSha === undefined)) ||
    (range !== undefined && value.next !== "reviewer") ||
    (child !== undefined &&
      value.next !== null &&
      value.next !== "builder" &&
      value.next !== "reviewer") ||
    (value.next === "builder" &&
      child !== undefined &&
      childBase === undefined &&
      range === undefined) ||
    (value.next === null && typeof value.stop !== "string")
  ) {
    throw new OutcomeError(
      "MALFORMED",
      "Routing omitted a required target or stop reason",
    );
  }
  if (
    (requestedRole === "reviewer" || requestedRole === "shipper") &&
    value.next === "builder" &&
    object(value.blocked) &&
    value.blocked.ok === false &&
    value.blocked.code === "STALE" &&
    typeof value.blocked.message === "string"
  ) {
    throw new OutcomeError("STALE", value.blocked.message, value.blocked.data);
  }

  return {
    issue,
    next: value.next as WorkerRole | null,
    stop: typeof value.stop === "string" ? value.stop : null,
    ...(pr === undefined ? {} : { pr }),
    ...(headSha === undefined ? {} : { headSha }),
    ...(baseSha === undefined ? {} : { baseSha }),
    ...(policySha === undefined ? {} : { policySha }),
    ...(epic === undefined ? {} : { epic }),
    ...(child === undefined ? {} : { child }),
    ...(childBase === undefined ? {} : { childBase }),
    ...(branch === undefined ? {} : { branch }),
    ...(range === undefined ? {} : { range }),
    ...(namespace === undefined ? {} : { namespace }),
    ciBuildRepair,
    fingerprint: JSON.stringify([
      target.kind,
      target.number,
      issue,
      pr,
      value.next,
      value.stop,
      value.current ?? value.state,
      headSha,
      baseSha,
      policySha,
      value.configDigest,
      ciBuildRepair,
      ...(namespace === undefined ? [] : [namespace]),
      ...(epic === undefined
        ? []
        : [epic, child, childBase, branch, range ?? null]),
    ]),
  };
}

function terminal(stop: string | null): boolean {
  return (
    stop !== null &&
    [
      "done",
      "closed",
      "merged",
      "complete",
      "terminal",
      "issue is closed",
      "pull request is merged",
      "pull request is closed",
    ].includes(stop)
  );
}

async function git(
  dependencies: SchedulerDependencies,
  cwd: string,
  args: readonly string[],
  role: WorkerRole = "builder",
  githubAuth = false,
): Promise<string> {
  const result = await (
    dependencies.gitRunner?.(role) ?? dependencies.runner
  ).run({
    command: "git",
    args: [
      ...(githubAuth ? [] : ["-c", "core.hooksPath=/dev/null"]),
      "-c",
      "core.fsmonitor=false",
      ...args,
    ],
    ...(githubAuth ? { githubAuth: true } : {}),
    cwd,
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      GIT_TERMINAL_PROMPT: "0",
      ...(githubAuth ? {} : { GIT_CONFIG_NOSYSTEM: "1" }),
    },
    inheritEnv: [],
    timeoutMs: 30_000,
    ...(dependencies.signal === undefined
      ? {}
      : { signal: dependencies.signal }),
  });
  if (result.exitCode !== 0 || result.timedOut) {
    throw new OutcomeError("GIT_FAILURE", "Managed worktree operation failed", {
      operation: args[0],
      exitCode: result.exitCode,
      timedOut: result.timedOut,
      stderrTail: result.stderr.slice(-GIT_DIAGNOSTIC_TAIL_CHARACTERS),
    });
  }

  return result.stdout.trim();
}

async function ensureCommit(
  dependencies: SchedulerDependencies,
  cwd: string,
  commit: string,
  role: WorkerRole,
): Promise<void> {
  try {
    await git(
      dependencies,
      cwd,
      ["cat-file", "-e", `${commit}^{commit}`],
      role,
    );
  } catch (error) {
    if (
      !(error instanceof OutcomeError) ||
      error.outcome.code !== "GIT_FAILURE"
    )
      throw error;
    if (dependencies.gitRunner === undefined) {
      throw new OutcomeError(
        "NOT_FOUND",
        "Immutable worktree base is absent; configure scoped Git transport before fetching it",
      );
    }
    await git(
      dependencies,
      cwd,
      [
        "fetch",
        "--no-tags",
        "--no-write-fetch-head",
        `https://github.com/${dependencies.repo}.git`,
        commit,
      ],
      role,
      true,
    );
    await git(
      dependencies,
      cwd,
      ["cat-file", "-e", `${commit}^{commit}`],
      role,
    );
  }
}

function repositoryFromRemote(value: string): string | undefined {
  const match =
    /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/.exec(
      value,
    );
  return match?.[1];
}

async function repositoryContext(
  dependencies: SchedulerDependencies,
  role: WorkerRole = "builder",
): Promise<RepositoryContext> {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(dependencies.repo)) {
    throw new OutcomeError(
      "CONFIG_INVALID",
      "Scheduler requires an exact owner/repository identity",
    );
  }
  const cwd = await realpath(dependencies.cwd);
  const root = await realpath(
    await git(dependencies, cwd, ["rev-parse", "--show-toplevel"], role),
  );
  if (root !== cwd) {
    throw new OutcomeError(
      "CONFLICT",
      "Registered project path must be the exact repository root",
    );
  }
  const remote = await git(
    dependencies,
    cwd,
    ["remote", "get-url", "origin"],
    role,
  );
  if (repositoryFromRemote(remote) !== dependencies.repo) {
    throw new OutcomeError(
      "CONFLICT",
      "Registered repository does not match the checkout origin",
    );
  }
  const common = await realpath(
    await git(
      dependencies,
      cwd,
      ["rev-parse", "--path-format=absolute", "--git-common-dir"],
      role,
    ),
  );
  return { cwd, directory: path.join(common, "agent-pipeline") };
}

async function readJson(file: string): Promise<unknown> {
  const info = await lstat(file);
  if (!info.isFile() || info.isSymbolicLink()) {
    throw new OutcomeError(
      "CONFLICT",
      "Managed metadata must be a regular file",
    );
  }
  try {
    return JSON.parse(await readFile(file, "utf8")) as unknown;
  } catch {
    throw new OutcomeError(
      "MALFORMED",
      "Managed metadata is unreadable; inspect it before recovery",
    );
  }
}

async function ensureDirectory(directory: string): Promise<void> {
  try {
    await mkdir(directory, { mode: 0o700 });
  } catch (error) {
    if (!(
      error instanceof Error &&
      "code" in error &&
      error.code === "EEXIST"
    )) {
      throw error;
    }
    const info = await lstat(directory);
    if (!info.isDirectory() || info.isSymbolicLink()) {
      throw new OutcomeError(
        "CONFLICT",
        "Managed state directory is not a real directory",
      );
    }
  }
}

async function acquireLock(
  context: RepositoryContext,
  issue: number,
): Promise<{
  directory: string;
  lock: LaneLock;
}> {
  await ensureDirectory(context.directory);
  await ensureDirectory(path.join(context.directory, "locks"));
  const directory = path.join(context.directory, "locks", String(issue));
  try {
    await mkdir(directory, { mode: 0o700 });
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EEXIST") {
      throw new OutcomeError(
        "CONFLICT",
        "A managed lane lock already exists; inspect or explicitly recover it before resuming",
      );
    }
    throw error;
  }
  const lock: LaneLock = {
    version: 1,
    id: randomUUID(),
    pid: process.pid,
    hostname: hostname(),
    issue,
    startedAt: new Date().toISOString(),
    workerState: "idle",
  };
  await writeFile(path.join(directory, "owner.json"), JSON.stringify(lock), {
    flag: "wx",
    mode: 0o600,
  });
  return { directory, lock };
}

async function releaseLock(directory: string, lock: LaneLock): Promise<void> {
  const current = await readJson(path.join(directory, "owner.json"));
  if (!object(current) || current.id !== lock.id) {
    throw new OutcomeError("CONFLICT", "Managed lane lock ownership changed");
  }
  try {
    await unlink(path.join(directory, "worker.json"));
  } catch (error) {
    if (!missing(error)) throw error;
  }
  await unlink(path.join(directory, "owner.json"));
  await rmdir(directory);
}

async function readLaneMetadata(
  dependencies: SchedulerDependencies,
  context: RepositoryContext,
  issue: number,
): Promise<LaneMetadata | undefined> {
  const directory = path.join(context.directory, "lanes");
  let existing: unknown;
  try {
    const info = await lstat(directory);
    if (!info.isDirectory() || info.isSymbolicLink()) {
      throw new OutcomeError(
        "CONFLICT",
        "Managed lane state directory is not a real directory",
      );
    }
    existing = await readJson(path.join(directory, `${issue}.json`));
  } catch (error) {
    if (missing(error)) return undefined;
    throw error;
  }
  const worktree = path.join(context.directory, "worktrees", `issue-${issue}`);
  if (!matchesLaneMetadata(existing, dependencies.repo, issue, worktree)) {
    throw new OutcomeError(
      "CONFLICT",
      "Existing lane metadata does not match this managed issue",
    );
  }
  return existing;
}

async function checkLaneWorktree(
  context: RepositoryContext,
  metadata: LaneMetadata,
): Promise<void> {
  const worktree = metadata.worktree;
  try {
    for (const directory of [path.dirname(worktree), worktree]) {
      const info = await lstat(directory);
      if (!info.isDirectory() || info.isSymbolicLink()) {
        throw new OutcomeError(
          "CONFLICT",
          "Existing managed worktree is linked elsewhere or is not a directory",
        );
      }
    }
    if ((await realpath(worktree)) !== worktree) {
      throw new OutcomeError(
        "CONFLICT",
        "Existing managed worktree is linked elsewhere",
      );
    }
  } catch (error) {
    if (!missing(error)) throw error;
    const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
    const argv = ["git", "worktree", "add", "--", worktree, metadata.branch];
    throw new OutcomeError(
      "NOT_FOUND",
      `Managed lane worktree is missing: ${worktree}. Recovery does not recreate checkouts automatically. With the supervisor stopped and no live claim, restore the existing lane branch from ${context.cwd}: ${argv.map(quote).join(" ")}. If Git reports a stale worktree registration, follow OPERATOR.md before retrying; do not force checkout or delete the lane branch.`,
      {
        kind: "missing-lane-worktree",
        worktree,
        branch: metadata.branch,
        recovery: { cwd: context.cwd, argv },
      },
    );
  }
}

async function laneWorktree(
  dependencies: SchedulerDependencies,
  context: RepositoryContext,
  route: Route,
): Promise<LaneMetadata> {
  const role = route.next ?? "builder";
  const readOnly =
    role === "reviewer" || role === "shipper" || role === "ci-healer";
  await ensureDirectory(path.join(context.directory, "lanes"));
  await ensureDirectory(path.join(context.directory, "worktrees"));
  const worktree = path.join(
    context.directory,
    "worktrees",
    `issue-${route.issue}`,
  );
  const existing = await readLaneMetadata(dependencies, context, route.issue);
  if (existing !== undefined) {
    const metadata = existing;
    if (readOnly) return metadata;
    if (metadata.mode === "read-only") {
      throw new OutcomeError(
        "CONFLICT",
        "This lane has only review metadata, not an owned builder checkout",
      );
    }
    await checkLaneWorktree(context, metadata);
    const branch = await git(
      dependencies,
      worktree,
      ["branch", "--show-current"],
      role,
    );
    const root = await git(
      dependencies,
      worktree,
      ["rev-parse", "--show-toplevel"],
      role,
    );
    if (branch !== metadata.branch || root !== worktree) {
      throw new OutcomeError(
        "CONFLICT",
        "Existing managed worktree identity changed",
      );
    }
    // A matching builder lane retains its scoped edits for the next managed
    // stage. The command layer revalidates the worker-bound resume capability.
    return metadata;
  }
  try {
    await lstat(worktree);
    throw new OutcomeError(
      "CONFLICT",
      "Refusing to adopt an existing unowned worktree",
    );
  } catch (error) {
    if (!missing(error)) throw error;
  }
  const baseSha = route.baseSha ?? route.policySha;
  if (baseSha === undefined) {
    throw new OutcomeError(
      "MALFORMED",
      "Routing omitted the immutable base for a new managed worktree",
    );
  }
  const nonce = randomUUID();
  if (!readOnly && route.pr !== undefined) {
    throw new OutcomeError(
      "CONFLICT",
      "An existing PR requires its matching managed builder worktree; refusing to guess a new checkout",
    );
  }
  const metadata: LaneMetadata = {
    version: 1,
    repository: dependencies.repo,
    issue: route.issue,
    nonce,
    branch: `agent-pipeline/issue-${route.issue}-${nonce.slice(0, 8)}`,
    worktree,
    baseSha,
    mode: readOnly ? "read-only" : "build",
  };
  if (!readOnly) await ensureCommit(dependencies, context.cwd, baseSha, role);
  await writeFile(
    path.join(context.directory, "lanes", `${route.issue}.json`),
    JSON.stringify(metadata),
    { flag: "wx", mode: 0o600 },
  );
  if (readOnly) return metadata;
  await git(
    dependencies,
    context.cwd,
    ["worktree", "add", "-b", metadata.branch, "--", worktree, baseSha],
    role,
  );
  return metadata;
}

function claimArgs(action: string, route: Route, nonce: string): string[] {
  return [
    "claim",
    action,
    "--issue",
    String(route.issue),
    "--lane-nonce",
    nonce,
    ...(route.pr === undefined ? [] : ["--pr", String(route.pr)]),
  ];
}

function childClaimArgs(
  action: string,
  child: number,
  nonce: string,
): string[] {
  return ["claim", action, "--issue", String(child), "--lane-nonce", nonce];
}

function claimExpiry(value: unknown, nonce: string): number {
  const claim = object(value) && object(value.claim) ? value.claim : undefined;
  const expiresAt =
    claim !== undefined && typeof claim.expiresAt === "string"
      ? Date.parse(claim.expiresAt)
      : NaN;
  if (
    claim?.laneNonce !== nonce ||
    !Number.isFinite(expiresAt) ||
    expiresAt <= Date.now()
  ) {
    throw new OutcomeError(
      "MALFORMED",
      "Claim read-back omitted a live matching nonce and expiration",
    );
  }
  return expiresAt;
}

async function readRoute(
  dependencies: SchedulerDependencies,
  issue: number,
  role: WorkerRole = "builder",
  pr?: number,
): Promise<Route> {
  return decodeRoute(
    checked(
      await dependencies.execute(
        [
          "operate",
          "next-state",
          pr === undefined ? "--issue" : "--pr",
          String(pr ?? issue),
        ],
        { cwd: dependencies.cwd, role },
      ),
    ),
    issue,
    role,
  );
}

async function runLane(
  issue: number,
  options: LaneRunOptions,
  dependencies: SchedulerDependencies,
  context: RepositoryContext,
  initialRoute?: Route,
): Promise<LaneReport> {
  const started = performance.now();
  const deadline = new AbortController();
  const cancelDeadline = (dependencies.laneDeadline ?? timerDeadline)(
    () => deadline.abort(),
    options.timeoutMs ?? 60 * 60_000,
  );
  const originalExecute = dependencies.execute;
  // Stage checkouts must still be removed after the lane deadline or an
  // operator cancellation, so their removal runs without any abort signal.
  const cleanupDependencies = { ...dependencies };
  delete cleanupDependencies.signal;
  const stageWorktrees: Array<{ path: string; role: WorkerRole }> = [];
  const laneSignal =
    options.signal === undefined
      ? deadline.signal
      : AbortSignal.any([deadline.signal, options.signal]);
  dependencies = {
    ...dependencies,
    signal: laneSignal,
    execute: (argv, scope) =>
      originalExecute(argv, {
        ...scope,
        signal:
          scope.signal === undefined
            ? laneSignal
            : AbortSignal.any([laneSignal, scope.signal]),
      }),
  };
  const report: LaneReport = {
    issue,
    status: "parked",
    reason: "not-started",
    next: null,
    steps: 0,
    elapsedMs: 0,
    workers: [],
    worktrees: [],
  };
  let owned: Awaited<ReturnType<typeof acquireLock>> | undefined;
  let metadata: LaneMetadata | undefined;
  let lease: Route | undefined;
  let leaseExpiresAt: number | undefined;
  const childLeases = new Map<number, number>();
  let renewalFailure: FailureOutcome | undefined;
  let activeStage:
    Pick<RetryStageUpdate, "issue" | "stageId" | "role"> | undefined;
  let settlingStage = false;
  let stageReserved = false;
  let stageUsage: WorkerUsage | undefined;
  const settleStage = async (
    status: RetryStageUpdate["status"],
    code?: string,
  ) => {
    if (activeStage === undefined) return;
    settlingStage = true;
    const update: RetryStageUpdate = {
      ...activeStage,
      status,
      usage: stageUsage ?? {
        source: "runtime",
        aiCredits: absent("Stage has no runtime usage record"),
      },
      ...(code === undefined ? {} : { code }),
    };
    await retryRateLimitedCleanup(() => cleanupDependencies.retryStage(update));
    activeStage = undefined;
    stageReserved = false;
    settlingStage = false;
  };
  const readRole = options.requestedRole ?? "builder";
  const observe = (route: Route) => {
    report.next = route.next;
    report.observed = {
      next: route.next,
      stop: route.stop,
      ...(route.pr === undefined ? {} : { pr: route.pr }),
      ...(route.headSha === undefined ? {} : { headSha: route.headSha }),
    };
    if (
      [
        "repair-budget-spent",
        "machinery-budget-spent",
        "retry-budget-unreadable",
        "spend-cap-reached",
      ].includes(route.stop ?? "")
    ) {
      report.phase = "needs-operator";
    }
  };
  const waitForRateLimit = (error: unknown) => {
    const limit = rateLimitFromError(error);
    if (limit === undefined) return;
    report.phase = "waiting";
    report.reason = "rate-limited";
    report.resetAt = limit.resetAt;
    report.next = null;
  };
  try {
    let route =
      initialRoute ??
      (await readRoute(dependencies, issue, readRole, options.routePr));
    observe(route);
    if (options.dryRun) {
      report.status = "dry-run";
      report.reason =
        route.stop ??
        (options.requestedRole !== undefined &&
        route.next !== options.requestedRole
          ? "role-not-routable"
          : "ready");
      return report;
    }
    owned = await acquireLock(context, issue);
    // Another manager may have completed a stage while this manager waited for GitHub.
    route = await readRoute(dependencies, issue, readRole, options.routePr);
    for (let step = 0; step < (options.maxSteps ?? 12); step += 1) {
      observe(route);
      if (route.next === null) {
        report.reason = route.stop ?? "routing-stopped";
        if (terminal(route.stop)) {
          report.status = "completed";
        }
        return report;
      }
      if (
        options.requestedRole !== undefined &&
        route.next !== options.requestedRole
      ) {
        report.reason = "role-not-routable";
        return report;
      }
      if (laneSignal.aborted) {
        report.reason = deadline.signal.aborted ? "lane-timeout" : "cancelled";
        return report;
      }
      const remaining =
        (options.timeoutMs ?? 60 * 60_000) - (performance.now() - started);
      if (remaining <= 0) {
        report.reason = "lane-timeout";
        return report;
      }
      activeStage = { issue, stageId: randomUUID(), role: route.next };
      stageReserved = false;
      stageUsage = undefined;
      metadata ??= await laneWorktree(dependencies, context, route);
      if (route.branch !== undefined && route.branch !== metadata.branch) {
        throw new OutcomeError(
          "CONFLICT",
          "The epic branch does not match this lane's managed checkout",
          { branch: route.branch, laneBranch: metadata.branch },
        );
      }
      const readOnly =
        route.next === "reviewer" ||
        route.next === "shipper" ||
        route.next === "ci-healer";
      if (!readOnly && metadata.mode === "read-only") {
        throw new OutcomeError(
          "CONFLICT",
          "This lane has no owned builder checkout to resume",
        );
      }
      if (!readOnly && !report.worktrees.includes(metadata.worktree)) {
        report.worktrees.push(metadata.worktree);
      }
      const stageDirectory = path.join(
        context.directory,
        "stages",
        `${issue}-${randomUUID()}`,
      );
      await ensureDirectory(path.join(context.directory, "stages"));
      await mkdir(stageDirectory, { mode: 0o700 });
      let cwd = metadata.worktree;
      let review: { directory: string; diffFile: string } | undefined;
      if (readOnly) {
        cwd = path.join(
          context.directory,
          "worktrees",
          `${route.next}-${issue}-${randomUUID()}`,
        );
        await ensureCommit(
          dependencies,
          context.cwd,
          route.baseSha ?? metadata.baseSha,
          route.next,
        );
        await git(
          dependencies,
          context.cwd,
          [
            "worktree",
            "add",
            "--detach",
            "--",
            cwd,
            route.baseSha ?? metadata.baseSha,
          ],
          route.next,
        );
        stageWorktrees.push({ path: cwd, role: route.next });
        report.worktrees.push(cwd);
      }
      if (route.next === "reviewer") {
        const range = route.range;
        const prepared = checked(
          await dependencies.execute(
            range === undefined
              ? [
                  "review",
                  "prepare",
                  "--pr",
                  String(route.pr),
                  "--sha",
                  route.headSha!,
                ]
              : [
                  "review",
                  "prepare",
                  "--issue",
                  String(range.issue),
                  "--branch",
                  range.branch,
                  "--base",
                  range.baseSha,
                  "--head",
                  range.headSha,
                ],
            { cwd, role: "reviewer" },
          ),
        );
        if (
          !object(prepared) ||
          (range === undefined
            ? prepared.pr !== route.pr || prepared.headSha !== route.headSha
            : prepared.shape !== "range" ||
              prepared.issue !== range.issue ||
              !object(prepared.range) ||
              prepared.range.headSha !== range.headSha ||
              prepared.range.contentDigest !== range.contentDigest) ||
          typeof prepared.directory !== "string" ||
          typeof prepared.diffFile !== "string" ||
          !path.isAbsolute(prepared.directory) ||
          path
            .relative(path.dirname(context.directory), prepared.directory)
            .startsWith("..") ||
          prepared.diffFile !== path.join(prepared.directory, "review.patch")
        ) {
          activeStage = undefined;
          throw new OutcomeError(
            "MALFORMED",
            "Review preparation returned no matching immutable patch",
          );
        }
        review = { directory: prepared.directory, diffFile: prepared.diffFile };
      }
      if (route.next === "builder") {
        const acquired = checked(
          await dependencies.execute(
            claimArgs("acquire", route, metadata.nonce),
            {
              cwd,
              role: "builder",
            },
          ),
        );
        lease = route;
        leaseExpiresAt = claimExpiry(acquired, metadata.nonce);
        if (route.child !== undefined && !childLeases.has(route.child)) {
          // A child's range binds to a claim carrying the epic lane's nonce.
          childLeases.set(
            route.child,
            claimExpiry(
              checked(
                await dependencies.execute(
                  childClaimArgs("acquire", route.child, metadata.nonce),
                  { cwd, role: "builder" },
                ),
              ),
              metadata.nonce,
            ),
          );
        }
      }
      const workerRole = route.next;
      const managedDirtyResume =
        workerRole === "builder" &&
        ((await git(
          dependencies,
          cwd,
          ["status", "--porcelain", "--untracked-files=all"],
          "builder",
        )) !== "" ||
          (await new GitAdapter(
            dependencies.gitRunner?.("builder") ?? dependencies.runner,
            cwd,
          ).hasSyncWork()));
      const beforeWorker = await readRoute(
        dependencies,
        issue,
        readRole,
        options.routePr,
      );
      if (
        beforeWorker.next !== workerRole ||
        beforeWorker.pr !== route.pr ||
        beforeWorker.headSha !== route.headSha ||
        beforeWorker.ciBuildRepair !== route.ciBuildRepair ||
        beforeWorker.child !== route.child ||
        JSON.stringify(beforeWorker.range) !== JSON.stringify(route.range)
      ) {
        route = beforeWorker;
        observe(route);
        if (lease !== undefined) lease = beforeWorker;
        continue;
      }
      route = beforeWorker;
      if (lease !== undefined) lease = beforeWorker;
      await dependencies.retryStage({ ...activeStage, status: "running" });
      stageReserved = true;
      const controller = new AbortController();
      const signal = AbortSignal.any([controller.signal, laneSignal]);
      let lastRenewalError: FailureOutcome | undefined;
      let renewal: Promise<void> | undefined;
      let renewalExpiryTimer: ReturnType<typeof setTimeout> | undefined;
      let renewalStopped = false;
      const renewalExpiresAt = () =>
        Math.min(leaseExpiresAt ?? Infinity, ...childLeases.values());
      const renewalIntervalMs = Math.max(
        1,
        Math.min(
          dependencies.claimRenewalMs ?? 30_000,
          Math.floor((renewalExpiresAt() - Date.now()) / 3),
        ),
      );
      const renewalSafetyMs = Math.max(
        CLAIM_RENEWAL_SAFETY_MS,
        renewalIntervalMs,
      );
      const abortForRenewalFailure = (failure: FailureOutcome) => {
        if (renewalFailure !== undefined) return;
        renewalFailure = failure;
        controller.abort();
      };
      const abortForRenewalDeadline = () =>
        abortForRenewalFailure(
          new OutcomeError(
            "STALE",
            "Claim renewal could not complete safely before lease expiry",
            lastRenewalError === undefined ? undefined : { lastRenewalError },
          ).outcome,
        );
      const armRenewalExpiry = () => {
        if (renewalStopped) return;
        if (renewalExpiryTimer !== undefined) clearTimeout(renewalExpiryTimer);
        if (leaseExpiresAt === undefined) return;
        const deadline = renewalExpiresAt() - renewalSafetyMs;
        renewalExpiryTimer = setTimeout(
          () => {
            if (Date.now() < deadline) {
              armRenewalExpiry();
              return;
            }
            abortForRenewalDeadline();
          },
          Math.max(1, deadline - Date.now()),
        );
      };
      armRenewalExpiry();
      const timer =
        lease === undefined
          ? undefined
          : setInterval(() => {
              if (renewal !== undefined || renewalFailure !== undefined) return;
              renewal = dependencies
                .execute(claimArgs("renew", lease!, metadata!.nonce), {
                  cwd: metadata!.worktree,
                  role: "builder",
                  signal,
                })
                .then(async (outcome) => {
                  leaseExpiresAt = claimExpiry(
                    checked(outcome),
                    metadata!.nonce,
                  );
                  armRenewalExpiry();
                  for (const child of childLeases.keys()) {
                    childLeases.set(
                      child,
                      claimExpiry(
                        checked(
                          await dependencies.execute(
                            childClaimArgs("renew", child, metadata!.nonce),
                            {
                              cwd: metadata!.worktree,
                              role: "builder",
                              signal,
                            },
                          ),
                        ),
                        metadata!.nonce,
                      ),
                    );
                    armRenewalExpiry();
                  }
                  lastRenewalError = undefined;
                })
                .catch((error: unknown) => {
                  const failure = failureFromUnknown(error);
                  lastRenewalError = failure;
                  if (
                    failure.code !== "TRANSIENT" ||
                    leaseExpiresAt === undefined
                  ) {
                    abortForRenewalFailure(failure);
                  } else if (
                    Date.now() + renewalIntervalMs + renewalSafetyMs >=
                    renewalExpiresAt()
                  ) {
                    abortForRenewalDeadline();
                  }
                })
                .finally(() => {
                  renewal = undefined;
                });
            }, renewalIntervalMs);
      const workerRecord = path.join(owned.directory, "worker.json");
      // Budget readers identify the caller's reservation from the worker environment.
      const workerRunId = activeStage.stageId;
      const laneNonce = metadata.nonce;
      let preparedIssueContract: { title: string; body: string } | undefined;
      let preparedReviewVerdicts: BuildReviewVerdict[] | undefined;
      let preparedCiFindings: BuildCiFindings | undefined;
      let preparedSyncConflict:
        | { conflicts: string[]; preservedPaths: string[]; snapshotRef: string }
        | undefined;
      let dirtyContinuation:
        | {
            paths: string[];
            commits: Array<{ sha: string; subject: string }>;
          }
        | undefined;
      const scopeIssue = route.child ?? issue;
      try {
        if (managedDirtyResume) {
          const worktree = await realpath(cwd);
          const preflight = async (
            action: "sync" | "prepare",
            keepConflicts = false,
          ) => {
            try {
              return await withManagedDirtyResumeScope(
                {
                  action,
                  issue: scopeIssue,
                  laneNonce,
                  worktree,
                  role: "builder",
                  workerRunId,
                  stageDirectory,
                  signal,
                },
                async () =>
                  await dependencies.execute(
                    [
                      "build",
                      action,
                      "--issue",
                      String(scopeIssue),
                      "--lane-nonce",
                      laneNonce,
                      ...(route.pr === undefined
                        ? []
                        : ["--pr", String(route.pr)]),
                      ...(keepConflicts ? ["--keep-conflicts"] : []),
                    ],
                    { cwd, role: "builder", signal },
                  ),
              );
            } catch (error) {
              if (
                action !== "sync" ||
                !(error instanceof OutcomeError) ||
                error.outcome.code !== "BLOCKED"
              )
                throw error;
              return error.outcome;
            }
          };
          // Syncing would rewrite the earlier children's approved ranges.
          let conflictContext: unknown;
          if (route.epic === undefined) {
            let synchronized = await preflight("sync");
            const restored: unknown = synchronized.data;
            if (
              !synchronized.ok &&
              synchronized.code === "BLOCKED" &&
              object(restored) &&
              restored.restored === true &&
              stringPaths(restored.conflicts) &&
              restored.conflicts.length > 0 &&
              typeof restored.snapshotRef === "string" &&
              /^refs\/agent-pipeline\/sync\/[0-9a-f-]{36}$/.test(
                restored.snapshotRef,
              )
            )
              synchronized = await preflight("sync", true);
            const data: unknown = synchronized.data;
            if (
              !synchronized.ok &&
              synchronized.code === "BLOCKED" &&
              object(data) &&
              data.syncWork === true &&
              data.issue === scopeIssue &&
              data.kept === true &&
              data.restored === false &&
              stringPaths(data.conflicts) &&
              data.conflicts.length > 0 &&
              stringPaths(data.preservedPaths) &&
              typeof data.snapshotRef === "string" &&
              /^refs\/agent-pipeline\/sync\/[0-9a-f-]{36}$/.test(
                data.snapshotRef,
              )
            ) {
              preparedSyncConflict = {
                conflicts: data.conflicts,
                preservedPaths: data.preservedPaths,
                snapshotRef: data.snapshotRef,
              };
              conflictContext = data;
            } else checked(synchronized);
          }
          // Never run setup against unresolved conflicts. The guarded sync
          // supplies the same freshly read contract and repair findings.
          const prepared =
            conflictContext ?? checked(await preflight("prepare"));
          if (
            !object(prepared) ||
            !object(prepared.untrustedContract) ||
            typeof prepared.untrustedContract.title !== "string" ||
            typeof prepared.untrustedContract.body !== "string"
          ) {
            throw new OutcomeError(
              "MALFORMED",
              "Build preparation returned no matching issue contract",
            );
          }
          preparedIssueContract = {
            title: prepared.untrustedContract.title,
            body: prepared.untrustedContract.body,
          };
          if (!Array.isArray(prepared.reviewVerdicts)) {
            throw new OutcomeError(
              "MALFORMED",
              "Build preparation returned no readable review verdicts",
            );
          }
          preparedReviewVerdicts = prepared.reviewVerdicts.map((verdict) => {
            const parsed = BuildReviewVerdictSchema.safeParse(verdict);
            if (!parsed.success) {
              throw new OutcomeError(
                "MALFORMED",
                "Build preparation returned invalid review verdicts",
                { issues: parsed.error.issues },
              );
            }
            return parsed.data;
          });
          if (route.pr !== undefined) {
            const ci = BuildCiFindingsSchema.safeParse(prepared.ciFindings);
            if (!ci.success || ci.data.sha !== route.headSha)
              throw new OutcomeError(
                "MALFORMED",
                "Build preparation returned no matching CI findings state",
              );
            preparedCiFindings = ci.data;
          }
          const resumedGit = new GitAdapter(
            dependencies.gitRunner?.("builder") ?? dependencies.runner,
            cwd,
          );
          dirtyContinuation = {
            paths: await resumedGit.dirtyPaths(),
            commits: await resumedGit.commitsAfter(
              route.headSha ?? metadata.baseSha,
            ),
          };
        }
        if (
          workerRole === "builder" &&
          route.ciBuildRepair &&
          !managedDirtyResume
        ) {
          const findings = checked(
            await dependencies.execute(
              [
                "build",
                "ci-findings",
                "--issue",
                String(scopeIssue),
                "--lane-nonce",
                laneNonce,
                "--pr",
                String(route.pr),
                "--sha",
                route.headSha!,
              ],
              { cwd, role: "builder", signal },
            ),
          );
          const ci = BuildCiFindingsSchema.safeParse(
            object(findings) ? findings.ciFindings : undefined,
          );
          if (
            !object(findings) ||
            findings.issue !== scopeIssue ||
            findings.pr !== route.pr ||
            findings.sha !== route.headSha ||
            !ci.success ||
            ci.data.sha !== route.headSha
          )
            throw new OutcomeError(
              "MALFORMED",
              "CI findings returned no matching head-bound findings state",
            );
          preparedCiFindings = ci.data;
        }
        await writeFile(
          path.join(owned.directory, "owner.json"),
          JSON.stringify({
            ...owned.lock,
            workerState: "active",
          }),
          { mode: 0o600 },
        );
        await writeFile(
          workerRecord,
          JSON.stringify({ status: "launching", stageDirectory, cwd }),
          {
            mode: 0o600,
          },
        );
        const beforeCommit =
          workerRole === "builder"
            ? await git(dependencies, cwd, ["rev-parse", "HEAD"], workerRole)
            : undefined;
        stageUsage = {
          source: "runtime",
          aiCredits: unreadable("Runtime usage collection did not complete"),
        };
        const namespace = options.namespace ?? route.namespace;
        const worker = await runRuntimeWorker(
          {
            ...(options.modelSelection === undefined
              ? {}
              : { modelSelection: options.modelSelection }),
            runtime: options.runtime,
            role: workerRole,
            issue: route.range?.issue ?? scopeIssue,
            ...(route.epic === undefined
              ? {}
              : {
                  epicStage: {
                    epic: route.epic,
                    branch: metadata.branch,
                    ...(route.child === undefined
                      ? {}
                      : { child: route.child }),
                    ...(route.childBase === undefined
                      ? {}
                      : { childBase: route.childBase }),
                    ...(route.range === undefined
                      ? {}
                      : { range: route.range }),
                  },
                }),
            ...(route.pr === undefined ? {} : { pr: route.pr }),
            ...(route.headSha === undefined ? {} : { headSha: route.headSha }),
            cwd,
            laneNonce: metadata.nonce,
            stageDirectory,
            timeoutMs: Math.max(
              1,
              Math.floor(
                Math.min(
                  (options.timeoutMs ?? 60 * 60_000) -
                    (performance.now() - started),
                  options.workerTimeoutMs ?? 15 * 60_000,
                ),
              ),
            ),
            signal,
            onSpawn: (pid) => {
              writeFileSync(
                workerRecord,
                JSON.stringify({
                  status: "running",
                  pid,
                  processGroup: pid,
                  stageDirectory,
                  cwd,
                }),
                { mode: 0o600 },
              );
            },
            ...(review === undefined ? {} : { review }),
            ...(namespace === undefined ? {} : { namespace }),
            ...(options.maxAiCredits === undefined
              ? {}
              : { maxAiCredits: options.maxAiCredits }),
            workerRunId,
            ...(preparedIssueContract === undefined
              ? {}
              : { preparedIssueContract }),
            ...(preparedReviewVerdicts === undefined
              ? {}
              : { preparedReviewVerdicts }),
            ...(preparedCiFindings === undefined ? {} : { preparedCiFindings }),
            ...(preparedSyncConflict === undefined
              ? {}
              : { preparedSyncConflict }),
            ...(dirtyContinuation === undefined ? {} : { dirtyContinuation }),
          },
          dependencies,
        );
        stageUsage = worker.usage;
        renewalStopped = true;
        if (timer !== undefined) clearInterval(timer);
        if (renewalExpiryTimer !== undefined) clearTimeout(renewalExpiryTimer);
        if (renewal !== undefined) await renewal;
        report.workers.push(worker);
        report.steps += 1;
        const failed =
          worker.cancelled ||
          worker.timedOut ||
          worker.exitCode !== 0 ||
          worker.stopReason !== undefined;
        const machineryFailure =
          (renewalFailure !== undefined
            ? renewalFailure.code !== "RATE_LIMITED"
            : deadline.signal.aborted) ||
          (renewalFailure === undefined &&
            failed &&
            !worker.cancelled &&
            (worker.failure === undefined || machineryCode(worker.failure)));
        await settleStage(
          machineryFailure
            ? "machinery-failed"
            : failed || renewalFailure !== undefined
              ? "stopped"
              : "completed",
          renewalFailure?.code ??
            (failed
              ? (worker.failure ??
                (worker.timedOut ? "worker-timeout" : "worker-failed"))
              : undefined),
        );
        if (
          renewalFailure === undefined &&
          worker.stopReason?.code === "RATE_LIMITED"
        ) {
          throw new OutcomeError(
            "RATE_LIMITED",
            worker.stopReason.message,
            worker.stopReason.data,
          );
        }
        const after = await readRoute(
          { ...dependencies, execute: originalExecute },
          issue,
          readRole,
          options.routePr,
        );
        observe(after);
        if (lease !== undefined) lease = after;
        if (beforeCommit !== undefined) {
          const afterCommit = await git(
            dependencies,
            cwd,
            ["rev-parse", "HEAD"],
            workerRole,
          );
          if (afterCommit !== beforeCommit)
            report.commit = { before: beforeCommit, after: afterCommit };
          if (
            after.pr !== undefined &&
            after.headSha !== undefined &&
            (route.pr === undefined ||
              (route.pr === after.pr &&
                route.headSha !== undefined &&
                after.headSha !== route.headSha))
          ) {
            report.pullRequest = {
              number: after.pr,
              ...(route.pr === undefined ? {} : { before: route.headSha }),
              after: after.headSha,
            };
          }
        }
        if (report.phase === "needs-operator") {
          report.reason = after.stop!;
          if (renewalFailure !== undefined) report.error = renewalFailure;
          return report;
        }
        if (renewalFailure !== undefined) {
          report.reason = "claim-renewal-failed";
          report.error = {
            code: renewalFailure.code,
            message: renewalFailure.message,
            ...(renewalFailure.data === undefined
              ? {}
              : { data: renewalFailure.data }),
          };
          waitForRateLimit(
            new OutcomeError(
              renewalFailure.code,
              renewalFailure.message,
              renewalFailure.data,
            ),
          );
          return report;
        }
        if (failed) {
          if (worker.stopReason !== undefined) report.error = worker.stopReason;
          report.reason = deadline.signal.aborted
            ? "lane-timeout"
            : worker.timedOut
              ? "worker-timeout"
              : worker.cancelled
                ? "cancelled"
                : "worker-failed";
          return report;
        }
        if (options.singleStage) {
          report.reason = "stage-executed";
          return report;
        }
        if (after.fingerprint === route.fingerprint) {
          report.reason = "no-progress";
          return report;
        }
        route = after;
      } finally {
        renewalStopped = true;
        if (timer !== undefined) clearInterval(timer);
        if (renewalExpiryTimer !== undefined) clearTimeout(renewalExpiryTimer);
        if (renewal !== undefined) await renewal;
        try {
          await writeFile(
            workerRecord,
            JSON.stringify({ status: "stopped", stageDirectory, cwd }),
            {
              mode: 0o600,
            },
          );
        } finally {
          await writeFile(
            path.join(owned.directory, "owner.json"),
            JSON.stringify(owned.lock),
            { mode: 0o600 },
          );
        }
      }
    }
    observe(route);
    report.reason =
      route.next === null ? (route.stop ?? "routing-stopped") : "step-limit";
    if (route.next === null && terminal(route.stop))
      report.status = "completed";
  } catch (error) {
    const workerStopReason = report.workers.at(-1)?.stopReason;
    report.reason =
      renewalFailure !== undefined
        ? "claim-renewal-failed"
        : deadline.signal.aborted
          ? "lane-timeout"
          : options.signal?.aborted
            ? "cancelled"
            : reason(error);
    if (renewalFailure !== undefined) {
      report.error = {
        code: renewalFailure.code,
        message: renewalFailure.message,
        data: {
          renewalError: renewalFailure,
          followUpError: failureFromUnknown(error),
        },
      };
    } else if (workerStopReason !== undefined) {
      report.error = {
        ...workerStopReason,
        data: {
          workerStopReason,
          followUpError: failureFromUnknown(error),
        },
      };
    } else if (error instanceof OutcomeError) {
      report.error = {
        code: error.outcome.code,
        message: error.outcome.message,
        ...(error.outcome.data === undefined
          ? {}
          : { data: error.outcome.data }),
      };
    }
    if (
      error instanceof OutcomeError &&
      error.outcome.code === "BLOCKED" &&
      [
        "repair-budget-spent",
        "machinery-budget-spent",
        "retry-budget-unreadable",
        "spend-cap-reached",
      ].includes(error.outcome.message)
    ) {
      report.reason = error.outcome.message;
      report.phase = "needs-operator";
      if (!stageReserved) activeStage = undefined;
    }
    if (activeStage !== undefined && !settlingStage) {
      try {
        const failure = failureFromUnknown(error);
        await settleStage(
          rateLimitFromError(error) === undefined &&
            renewalFailure?.code !== "RATE_LIMITED" &&
            (deadline.signal.aborted ||
              renewalFailure !== undefined ||
              (!options.signal?.aborted && machineryOutcome(failure)))
            ? "machinery-failed"
            : "stopped",
          failure.code,
        );
      } catch (recordError) {
        report.reason = "retry-budget-unreadable";
        report.phase = "needs-operator";
        report.error = {
          code: failureFromUnknown(recordError).code,
          message: "Stage outcome could not be persisted",
          data: {
            stageError: failureFromUnknown(error),
            recordingError: failureFromUnknown(recordError),
          },
        };
      }
    } else if (settlingStage) {
      report.reason = "retry-budget-unreadable";
      report.phase = "needs-operator";
    }
    if (report.phase !== "needs-operator") {
      waitForRateLimit(error);
      if (renewalFailure !== undefined)
        waitForRateLimit(
          new OutcomeError(
            renewalFailure.code,
            renewalFailure.message,
            renewalFailure.data,
          ),
        );
    }
  } finally {
    cancelDeadline();
    if (metadata !== undefined) {
      for (const child of childLeases.keys()) {
        try {
          await retryRateLimitedCleanup(async () =>
            checked(
              await originalExecute(
                childClaimArgs("release", child, metadata!.nonce),
                { cwd: metadata!.worktree, role: "builder" },
              ),
            ),
          );
        } catch {
          // The child's claim lapses on its own; the epic claim release below reports.
        }
      }
    }
    if (lease !== undefined && metadata !== undefined) {
      try {
        const outcome = await retryRateLimitedCleanup(async () => {
          const result = await originalExecute(
            claimArgs("release", lease!, metadata!.nonce),
            {
              cwd: metadata!.worktree,
              role: "builder",
            },
          );
          if (!result.ok && result.code === "RATE_LIMITED") checked(result);
          return result;
        });
        report.claimRelease = outcome.code;
      } catch (error) {
        report.claimRelease = reason(error);
        if (report.phase !== "needs-operator") waitForRateLimit(error);
      }
    }
    for (const tree of stageWorktrees) {
      try {
        await git(
          cleanupDependencies,
          context.cwd,
          ["worktree", "remove", "--force", "--", tree.path],
          tree.role,
        );
      } catch {
        // A read-only stage checkout holds no lane work, so a failed removal
        // only leaves disk space behind and must not change the lane outcome.
      }
    }
    if (owned !== undefined) {
      try {
        await releaseLock(owned.directory, owned.lock);
      } catch (error) {
        report.status = "parked";
        report.reason = `lock-release-${reason(error)}`;
      }
    }
    report.elapsedMs = Math.round(performance.now() - started);
  }
  return report;
}

async function runLaneWithRetries(
  issue: number,
  options: LaneRunOptions,
  dependencies: SchedulerDependencies,
  context: RepositoryContext,
  initialRoute?: Route,
): Promise<LaneReport> {
  const started = performance.now();
  let lastReport: LaneReport | undefined;
  let lastFailure: OutcomeError | undefined;
  let first = true;
  try {
    return await retryTransient(
      "Supervisor pre-worker stage",
      async () => {
        const remaining =
          (options.timeoutMs ?? 60 * 60_000) - (performance.now() - started);
        if (remaining <= 0) {
          return {
            ...(lastReport ?? {
              issue,
              status: "parked" as const,
              next: null,
              steps: 0,
              workers: [],
              worktrees: [],
            }),
            reason: "lane-timeout",
            elapsedMs: Math.round(performance.now() - started),
          };
        }
        const route = first ? initialRoute : undefined;
        first = false;
        lastReport = await runLane(
          issue,
          { ...options, timeoutMs: remaining },
          dependencies,
          context,
          route,
        );
        if (
          lastReport.error?.code === "TRANSIENT" &&
          ["TRANSIENT", "worker-failed"].includes(lastReport.reason) &&
          !lastReport.workers.some((worker) => worker.started) &&
          lastReport.phase !== "needs-operator" &&
          (lastReport.claimRelease === undefined ||
            lastReport.claimRelease === "OK")
        ) {
          lastFailure = new OutcomeError(
            "TRANSIENT",
            "Stage failed before any worker started",
            lastReport,
          );
          throw lastFailure;
        }
        return {
          ...lastReport,
          elapsedMs: Math.round(performance.now() - started),
        };
      },
      options.signal,
    );
  } catch (error) {
    if (
      options.signal?.aborted &&
      error instanceof OutcomeError &&
      error.outcome.code === "COMMAND_FAILED"
    ) {
      return {
        ...(lastReport ?? {
          issue,
          status: "parked" as const,
          next: null,
          steps: 0,
          workers: [],
          worktrees: [],
        }),
        reason: "cancelled",
        elapsedMs: Math.round(performance.now() - started),
      };
    }
    if (error !== lastFailure || lastReport === undefined) throw error;
    return {
      ...lastReport,
      elapsedMs: Math.round(performance.now() - started),
    };
  }
}

export async function runAgentStage(
  options: AgentStageOptions,
  dependencies: SchedulerDependencies,
): Promise<AgentStageReport> {
  const started = performance.now();
  if (
    !workerRoles.includes(options.role) ||
    !["claude", "copilot"].includes(options.runtime) ||
    (options.issue === undefined) === (options.pr === undefined) ||
    (options.issue !== undefined && !positive(options.issue)) ||
    (options.pr !== undefined && !positive(options.pr)) ||
    (options.timeoutMs !== undefined &&
      (!positive(options.timeoutMs) || options.timeoutMs > 24 * 60 * 60_000)) ||
    (options.maxAiCredits !== undefined &&
      (options.runtime !== "copilot" ||
        !Number.isFinite(options.maxAiCredits) ||
        options.maxAiCredits < COPILOT_MIN_AI_CREDITS)) ||
    (dependencies.claimRenewalMs !== undefined &&
      !positive(dependencies.claimRenewalMs)) ||
    (options.namespace !== undefined &&
      (options.role !== "reviewer" ||
        options.namespace.trim() === "" ||
        options.namespace.length > 200 ||
        /[\r\n\0]/.test(options.namespace)))
  ) {
    throw new OutcomeError(
      "INVALID_INPUT",
      "A role stage requires one issue or PR, a supported role/runtime and valid limits",
    );
  }
  const context = await repositoryContext(dependencies, options.role);
  const value = await retryTransient(
    "Supervisor initial routing",
    async () =>
      checked(
        await dependencies.execute(
          [
            "operate",
            "next-state",
            options.pr === undefined ? "--issue" : "--pr",
            String(options.pr ?? options.issue),
          ],
          {
            cwd: context.cwd,
            role: options.role,
            ...(options.signal === undefined ? {} : { signal: options.signal }),
          },
        ),
      ),
    options.signal,
  );
  const target = object(value) && object(value.target) ? value.target : value;
  const issue =
    options.issue ??
    (object(target) && positive(target.issue)
      ? target.issue
      : object(value) && positive(value.issue)
        ? value.issue
        : undefined);
  if (issue === undefined) {
    throw new OutcomeError(
      "MALFORMED",
      "The PR has no verified issue identity for an isolated role stage",
    );
  }
  const initialRoute = decodeRoute(value, issue, options.role);
  const namespace = options.namespace ?? initialRoute.namespace;
  if (options.pr !== undefined && initialRoute.pr !== options.pr) {
    throw new OutcomeError(
      "MALFORMED",
      "Routing returned a different PR than requested",
    );
  }
  const lane = await runLaneWithRetries(
    issue,
    {
      issues: [issue],
      runtime: options.runtime,
      requestedRole: options.role,
      ...(options.modelSelection === undefined
        ? {}
        : { modelSelection: options.modelSelection }),
      singleStage: true,
      maxSteps: 1,
      timeoutMs: options.timeoutMs ?? 15 * 60_000,
      workerTimeoutMs: options.timeoutMs ?? 15 * 60_000,
      ...(options.pr === undefined ? {} : { routePr: options.pr }),
      ...(namespace === undefined ? {} : { namespace }),
      ...(options.dryRun === undefined ? {} : { dryRun: options.dryRun }),
      ...(options.maxAiCredits === undefined
        ? {}
        : { maxAiCredits: options.maxAiCredits }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    },
    dependencies,
    context,
    initialRoute,
  );
  const { status, ...observation } = lane;
  const execution: AgentStageReport["execution"] =
    status === "dry-run"
      ? "dry-run"
      : lane.reason === "stage-executed" &&
          (lane.claimRelease === undefined || lane.claimRelease === "OK")
        ? "completed"
        : lane.workers.length > 0
          ? "failed"
          : "parked";
  return {
    role: options.role,
    runtime: options.runtime,
    issue,
    ...(initialRoute.pr === undefined ? {} : { pr: initialRoute.pr }),
    ...(namespace === undefined ? {} : { namespace }),
    execution,
    delivery:
      options.role === "builder" &&
      initialRoute.pr !== undefined &&
      lane.commit !== undefined &&
      lane.pullRequest === undefined
        ? "committed-unpushed"
        : options.role !== "builder" || execution !== "completed"
          ? "not-asserted"
          : lane.pullRequest !== undefined
            ? "pull-request"
            : lane.commit !== undefined
              ? "committed"
              : "not-asserted",
    elapsedMs: Math.round(performance.now() - started),
    workerCount: lane.workers.filter((worker) => worker.started).length,
    observation,
  };
}

export async function operateRun(
  options: SchedulerOptions,
  dependencies: SchedulerDependencies,
): Promise<SchedulerReport> {
  const concurrency = options.concurrency ?? 1;
  if (
    !positive(concurrency) ||
    concurrency > maximumConcurrency ||
    options.issues.length === 0 ||
    options.issues.some((issue) => !positive(issue)) ||
    !["claude", "copilot"].includes(options.runtime) ||
    (options.maxSteps !== undefined &&
      (!positive(options.maxSteps) || options.maxSteps > 100)) ||
    (options.timeoutMs !== undefined &&
      (!positive(options.timeoutMs) || options.timeoutMs > 24 * 60 * 60_000)) ||
    (options.workerTimeoutMs !== undefined &&
      !positive(options.workerTimeoutMs)) ||
    (options.maxAiCredits !== undefined &&
      (options.runtime !== "copilot" ||
        !Number.isFinite(options.maxAiCredits) ||
        options.maxAiCredits < COPILOT_MIN_AI_CREDITS)) ||
    (dependencies.claimRenewalMs !== undefined &&
      !positive(dependencies.claimRenewalMs))
  ) {
    throw new OutcomeError(
      "INVALID_INPUT",
      "Invalid scheduler limits or issue selection",
    );
  }
  const started = performance.now();
  const context = await repositoryContext(dependencies);
  const issues = [...new Set(options.issues)];
  const lanes = new Array<LaneReport>(issues.length);
  let cursor = 0;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, issues.length) }, async () => {
      while (cursor < issues.length) {
        const index = cursor++;
        lanes[index] = await runLaneWithRetries(
          issues[index]!,
          options,
          dependencies,
          context,
        );
      }
    }),
  );
  return {
    runtime: options.runtime,
    concurrency,
    requested: options.issues.length,
    uniqueIssues: issues.length,
    elapsedMs: Math.round(performance.now() - started),
    workerCount: lanes.reduce(
      (sum, lane) =>
        sum + lane.workers.filter((worker) => worker.started).length,
      0,
    ),
    lanes,
  };
}

export interface ManagedLaneInspection {
  issue: number;
  locked: boolean;
  recovery:
    | "not-needed"
    | "manager-active"
    | "worker-active"
    | "lapsed-claim"
    | "manual-inspection-required"
    | "unreadable";
  claim?: unknown;
}

export async function inspectManagedLanes(
  dependencies: SchedulerDependencies,
  options: { localOnly?: boolean } = {},
): Promise<ManagedLaneInspection[]> {
  if (
    options.localOnly !== undefined &&
    typeof options.localOnly !== "boolean"
  ) {
    throw new OutcomeError("INVALID_INPUT", "Invalid managed inspection mode");
  }
  const context = await repositoryContext(dependencies);
  const entries = async (name: string) => {
    try {
      for (const directory of [
        context.directory,
        path.join(context.directory, name),
      ]) {
        const info = await lstat(directory);
        if (!info.isDirectory() || info.isSymbolicLink()) {
          throw new OutcomeError(
            "CONFLICT",
            "Managed inspection refuses linked state directories",
          );
        }
      }
      return await readdir(path.join(context.directory, name));
    } catch (error) {
      if (missing(error)) return [];
      throw error;
    }
  };
  const locks = await entries("locks");
  const lanes = (await entries("lanes")).map((file) =>
    file.replace(/\.json$/, ""),
  );
  const files = [...new Set([...locks, ...lanes])];
  const reports: ManagedLaneInspection[] = [];
  for (const file of files.sort()) {
    if (!/^[1-9]\d*$/.test(file)) {
      throw new OutcomeError(
        "MALFORMED",
        "Unknown managed lock entry requires manual inspection",
      );
    }
    const issue = Number(file);
    const inspection: ManagedLaneInspection = {
      issue,
      locked: locks.includes(file),
      recovery: "unreadable",
    };
    try {
      if (lanes.includes(file)) {
        const metadata = await readJson(
          path.join(context.directory, "lanes", `${file}.json`),
        );
        if (
          !matchesLaneMetadata(
            metadata,
            dependencies.repo,
            issue,
            path.join(context.directory, "worktrees", `issue-${issue}`),
          )
        ) {
          throw new OutcomeError(
            "MALFORMED",
            "Managed lane identity is unreadable",
          );
        }
      }
      if (inspection.locked) {
        const lockInfo = await lstat(
          path.join(context.directory, "locks", file),
        );
        if (!lockInfo.isDirectory() || lockInfo.isSymbolicLink()) {
          throw new OutcomeError(
            "CONFLICT",
            "Managed lock directory is linked",
          );
        }
        const owner = await readJson(
          path.join(context.directory, "locks", file, "owner.json"),
        );
        if (
          object(owner) &&
          owner.hostname === hostname() &&
          positive(owner.pid)
        ) {
          inspection.recovery = processAlive(owner.pid)
            ? "manager-active"
            : "manual-inspection-required";
          const worker = await inspectWorker(
            path.join(context.directory, "locks", file),
          );
          if (worker === "active") inspection.recovery = "worker-active";
          if (worker === "unknown") inspection.recovery = "unreadable";
        }
      } else {
        inspection.recovery = "not-needed";
      }
      if (!options.localOnly) {
        inspection.claim = checked(
          await dependencies.execute(["claim", "status", "--issue", file], {
            cwd: context.cwd,
            role: "builder",
          }),
        );
        if (
          !inspection.locked &&
          object(inspection.claim) &&
          inspection.claim.abandoned === true
        ) {
          inspection.recovery = "lapsed-claim";
        }
      }
    } catch {
      inspection.recovery = "unreadable";
    }

    reports.push(inspection);
  }
  return reports;
}

async function inspectWorker(
  directory: string,
): Promise<"active" | "stopped" | "unknown"> {
  let worker: unknown;
  try {
    worker = await readJson(path.join(directory, "worker.json"));
  } catch (error) {
    if (!missing(error)) return "unknown";
    try {
      const owner = await readJson(path.join(directory, "owner.json"));
      return object(owner) && owner.workerState === "idle"
        ? "stopped"
        : "unknown";
    } catch {
      return "unknown";
    }
  }
  if (!object(worker)) return "unknown";
  if (worker.status === "stopped") return "stopped";
  if (
    worker.status !== "running" ||
    !positive(worker.pid) ||
    worker.processGroup !== worker.pid
  ) {
    return "unknown";
  }
  return processAlive(worker.pid) || processAlive(worker.pid, true)
    ? "active"
    : "stopped";
}

export async function recoverManagedLane(
  issue: number,
  dependencies: SchedulerDependencies,
): Promise<{ lock: "recovered" | "not-held" }> {
  if (!positive(issue))
    throw new OutcomeError(
      "INVALID_INPUT",
      "Recovery requires one exact issue",
    );
  const context = await repositoryContext(dependencies);
  const directory = path.join(context.directory, "locks", String(issue));
  let locked = true;
  for (const component of [
    context.directory,
    path.join(context.directory, "locks"),
    directory,
  ]) {
    try {
      const info = await lstat(component);
      if (!info.isDirectory() || info.isSymbolicLink()) {
        throw new OutcomeError(
          "CONFLICT",
          "Recovery refuses linked state directories",
        );
      }
    } catch (error) {
      if (!missing(error)) throw error;
      locked = false;
      break;
    }
  }
  const metadata = await readLaneMetadata(dependencies, context, issue);
  if (metadata !== undefined && metadata.mode !== "read-only") {
    await checkLaneWorktree(context, metadata);
  }
  if (!locked) return { lock: "not-held" };
  let owner: unknown;
  const ownerFile = path.join(directory, "owner.json");
  try {
    owner = await readJson(ownerFile);
  } catch (error) {
    if (!missing(error)) throw error;
    throw new OutcomeError(
      "CONFLICT",
      `Managed lane lock owner is missing: ${ownerFile}; inspect the lock directory before recovery`,
    );
  }
  if (
    !object(owner) ||
    owner.version !== 1 ||
    owner.issue !== issue ||
    owner.hostname !== hostname() ||
    !positive(owner.pid) ||
    typeof owner.id !== "string" ||
    !/^[0-9a-f-]{36}$/i.test(owner.id)
  ) {
    throw new OutcomeError(
      "CONFLICT",
      "Unreadable or remote lane lock cannot be recovered automatically",
    );
  }
  if (processAlive(owner.pid)) {
    throw new OutcomeError("CONFLICT", "The lane manager is still running");
  }
  if ((await inspectWorker(directory)) !== "stopped") {
    throw new OutcomeError(
      "BLOCKED",
      "An active or unreadable worker process prevents lane recovery",
    );
  }
  const claim = checked(
    await dependencies.execute(["claim", "status", "--issue", String(issue)], {
      cwd: context.cwd,
      role: "builder",
    }),
  );
  if (
    !object(claim) ||
    (claim.winner !== undefined && claim.winner !== null) ||
    !Array.isArray(claim.contenders) ||
    claim.contenders.length > 0 ||
    !Array.isArray(claim.lapsed)
  ) {
    throw new OutcomeError(
      "BLOCKED",
      "A live or unreadable GitHub claim prevents lane recovery",
    );
  }
  const current = await readJson(path.join(directory, "owner.json"));
  if (!object(current) || current.id !== owner.id) {
    throw new OutcomeError(
      "CONFLICT",
      "Lane ownership changed during recovery",
    );
  }
  await ensureDirectory(path.join(context.directory, "recovered"));
  await rename(
    directory,
    path.join(context.directory, "recovered", `${issue}-${owner.id}`),
  );
  return { lock: "recovered" };
}

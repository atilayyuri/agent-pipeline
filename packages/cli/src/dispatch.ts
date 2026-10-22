import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import {
  booleanOption,
  option,
  parseArguments,
  rejectUnknownOptions,
  requiredOption,
  type ParsedArguments,
} from "./args.js";
import { executeCommand } from "./commands.js";
import {
  createWorkerEnvironment,
  redactCredentialError,
  resolveRepositoryCredential,
  resolveRoleCredential,
  validateRoleCredential,
  withRoleCredentials,
  type CredentialRole,
  type RoleCredential,
} from "./credentials.js";
import {
  credentialExpirationReport,
  readCredentialExpiration,
  type CredentialExpiration,
} from "./credential-expiry.js";
import { unreadable } from "./reading.js";
import { GitAdapter } from "./git.js";
import { GitHubAdapter, type GitHubPullRequest } from "./github.js";
import {
  resolveBuilderPolicy,
  resolveDefaultPolicy,
  resolvePullRequestBasePolicy,
  type TrustedPolicy,
} from "./policy.js";
import {
  hasRequiredReading,
  prepareRequiredReading,
} from "./required-reading.js";
import { decodeArtifact } from "./artifacts.js";
import { readOperatorLane } from "./operator-lanes.js";
import { installIntegration } from "./integrations.js";
import { enforceManagedPolicy } from "./managed-policy.js";
import { OutcomeError, success, type Outcome } from "./outcome.js";
import type { ProcessRequest, ProcessRunner } from "./process.js";
import {
  workerRoles,
  type RuntimeName,
  type RuntimeWorkerRequest,
  type WorkerRole,
} from "./runtime.js";
import {
  inspectManagedLanes,
  maximumConcurrency,
  operateRun,
  recoverManagedLane,
  runAgentStage,
  type LaneReport,
  type SchedulerDependencies,
} from "./scheduler.js";
import {
  loadUserConfig,
  normalizeHandle,
  pipelineRoles,
} from "./user-config.js";
import { recordRetryStage } from "./retry-budget.js";
import { withRetryReporting } from "./transient-retry.js";
import {
  COPILOT_MIN_AI_CREDITS,
  parseWorkerModelOverride,
} from "./runtime-policy.js";

type Environment = Readonly<Record<string, string | undefined>>;

export interface DispatchEnvironment {
  cwd: string;
  runner: ProcessRunner;
  environment?: Environment;
  signal?: AbortSignal;
  cliPath?: string;
}

function signalFor(
  outer?: AbortSignal,
  inner?: AbortSignal,
): AbortSignal | undefined {
  return outer === undefined
    ? inner
    : inner === undefined || outer === inner
      ? outer
      : AbortSignal.any([outer, inner]);
}

function bindRunner(
  runner: ProcessRunner,
  environment: Environment,
  signal?: AbortSignal,
  preserveWorkerPath = false,
): ProcessRunner {
  return {
    async run(request) {
      const combined = signalFor(signal, request.signal);
      if (combined?.aborted)
        throw new OutcomeError("COMMAND_FAILED", "Command was cancelled");
      const env = {
        ...Object.fromEntries(
          (request.inheritEnv ?? []).flatMap((name) =>
            environment[name] === undefined ? [] : [[name, environment[name]]],
          ),
        ),
        ...request.env,
      };
      for (const name of [
        "PATH",
        "HOME",
        "LANG",
        "LC_ALL",
        "XDG_CONFIG_HOME",
        "AGENT_PIPELINE_CONFIG_HOME",
        "CLAUDE_CONFIG_DIR",
        "COPILOT_HOME",
      ]) {
        if (name === "PATH" && preserveWorkerPath) continue;
        if (name in env && environment[name] !== undefined)
          env[name] = environment[name];
      }
      return await runner.run({
        ...request,
        env,
        inheritEnv: [],
        ...(combined === undefined ? {} : { signal: combined }),
      });
    },
  };
}

interface CommandRole {
  role?: CredentialRole;
  protected?: boolean;
  human?: boolean;
  required?: boolean;
}

function roleFor(parsed: ParsedArguments): CommandRole {
  const [group, action] = parsed.positionals;
  const numeric = /^[1-9]\d*$/.test(action ?? "");
  if (group === "triage") {
    if (action === "approve")
      return { role: "operator", protected: true, human: true };
    return {
      role: "triager",
      protected: action === "apply" || (numeric && parsed.options.has("state")),
    };
  }
  if (group === "build")
    return {
      role: "builder",
      protected: true,
      required:
        action === "push" || action === "sync" || action === "ci-findings",
    };
  if (group === "verify") return { role: "builder", protected: true };
  if (group === "claim")
    return { role: "builder", protected: action !== "status" };
  if (group === "plan-epic") {
    if (action === "inspect") return { role: "planner" };
    if (action === "approve")
      return { role: "operator", protected: true, human: true };
    return {
      role: action === "check" ? "plan-checker" : "planner",
      protected: true,
    };
  }
  if (group === "check-epic-plan")
    return { role: "plan-checker", protected: true };
  if (group === "epic" && action === "materialize")
    return { role: "operator", protected: true, human: true };
  if (group === "retry" && action === "reset")
    return { role: "operator", protected: true, human: true };
  if (group === "operate" && action === "bind")
    return { role: "operator", protected: true, human: true };
  if (group === "review")
    return {
      role: "reviewer",
      protected:
        action === "post" ||
        action === "prepare" ||
        parsed.options.has("verdict"),
    };
  if (group === "heal-ci")
    return {
      role: "ci-healer",
      protected: action === "rerun" || parsed.options.has("run-id"),
    };
  if (group === "ship")
    return { role: "shipper", protected: action !== "check" };
  if (group === "deploy")
    return { role: "deployer", protected: action === "record" };
  if (group === "release")
    return action === "authorize"
      ? { role: "operator", protected: true, human: true }
      : { role: "releaser" };
  if (group === "decide" && action === "record")
    return { role: "operator", protected: true, human: true };
  if (group === "handoff" && action === "claim")
    return { role: "operator", protected: true, required: true };
  if (group === "handoff" && action === "seal") return { role: "builder" };
  if (group === "report") return { role: "triager" };
  return {};
}

function runtimeOption(parsed: ParsedArguments, required = false): RuntimeName {
  const runtime = required
    ? requiredOption(parsed, "runtime")
    : option(parsed, "runtime", "claude");
  if (runtime !== "claude" && runtime !== "copilot") {
    throw new OutcomeError(
      "INVALID_INPUT",
      "--runtime must be claude or copilot",
    );
  }
  return runtime;
}

function boundedInteger(
  parsed: ParsedArguments,
  name: string,
  maximum = Number.MAX_SAFE_INTEGER,
): number | undefined {
  const value = option(parsed, name);
  if (value === undefined) return undefined;
  const number = Number(value);
  if (
    !/^[1-9]\d*$/.test(value) ||
    !Number.isSafeInteger(number) ||
    number > maximum
  ) {
    throw new OutcomeError(
      "INVALID_INPUT",
      `--${name} must be an integer between 1 and ${maximum}`,
    );
  }
  return number;
}

function issueList(parsed: ParsedArguments): number[] {
  const parts = (parsed.options.get("issue") ?? []).flatMap((value) =>
    value.split(",").map((part) => part.trim()),
  );
  if (
    parts.length === 0 ||
    parts.some(
      (part) => !/^[1-9]\d*$/.test(part) || !Number.isSafeInteger(Number(part)),
    )
  ) {
    throw new OutcomeError(
      "INVALID_INPUT",
      "--issue requires positive issue numbers, repeated or comma-separated",
    );
  }
  return parts.map(Number);
}

function creditLimit(
  parsed: ParsedArguments,
  runtime: RuntimeName,
): number | undefined {
  const value = option(parsed, "max-ai-credits");
  if (value === undefined) return undefined;
  const number = Number(value);
  if (
    !/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(value) ||
    !Number.isFinite(number) ||
    number <= 0 ||
    number > Number.MAX_SAFE_INTEGER
  ) {
    throw new OutcomeError(
      "INVALID_INPUT",
      "--max-ai-credits must be a finite positive number",
    );
  }
  if (runtime !== "copilot") {
    throw new OutcomeError(
      "INVALID_INPUT",
      "--max-ai-credits requires --runtime copilot and limits each worker, not the whole scan",
    );
  }
  if (number < COPILOT_MIN_AI_CREDITS) {
    throw new OutcomeError(
      "INVALID_INPUT",
      `--max-ai-credits must be at least ${COPILOT_MIN_AI_CREDITS} for Copilot`,
    );
  }
  return number;
}

function laneFailed(
  lane: Pick<LaneReport, "error" | "reason" | "claimRelease" | "workers">,
): boolean {
  return (
    lane.reason === "INTERNAL" ||
    lane.reason.startsWith("lock-release-") ||
    [
      "worker-failed",
      "worker-timeout",
      "lane-timeout",
      "cancelled",
      "claim-renewal-failed",
    ].includes(lane.reason) ||
    lane.error !== undefined ||
    (lane.claimRelease !== undefined && lane.claimRelease !== "OK") ||
    lane.workers.some(
      (worker) => worker.exitCode !== 0 || worker.timedOut || worker.cancelled,
    )
  );
}

export async function dispatchCommand(
  argv: readonly string[],
  options: DispatchEnvironment,
): Promise<Outcome> {
  return await withRetryReporting(() => dispatchCommandOnce(argv, options));
}

async function dispatchCommandOnce(
  argv: readonly string[],
  options: DispatchEnvironment,
): Promise<Outcome> {
  const parsed = parseArguments(argv);
  const [group, action] = parsed.positionals;
  const commandRole = roleFor(parsed);
  const environment = options.environment ?? process.env;
  const managed = environment.AGENT_PIPELINE_ROLE;
  const supervisor =
    group === "operate" && ["run", "inspect", "recover"].includes(action ?? "");
  const stage = group === "agent" && action === "run";
  const install = group === "integration" && action === "install";
  const base = bindRunner(options.runner, environment, options.signal);
  let config: ReturnType<typeof loadUserConfig> | undefined;
  const credentials = new Map<string, RoleCredential>();
  const credentialRepositories = new WeakMap<RoleCredential, string>();
  const validated = new Set<RoleCredential>();
  const loaded = () => (config ??= loadUserConfig(environment));

  const credential = async (
    role: CredentialRole | undefined,
    required: boolean,
    targetRepository?: string,
  ): Promise<RoleCredential | undefined> => {
    const user = (await loaded())?.config;
    const repo =
      commandRole.human || user?.authProfiles === undefined
        ? ""
        : (targetRepository ?? (await repository(base)));
    const project = user?.projects.find(
      (project) => project.repository.toLowerCase() === repo.toLowerCase(),
    );
    const profile =
      project?.authProfile === undefined
        ? undefined
        : user?.authProfiles?.[project.authProfile];
    const selected =
      role ??
      (user?.authProfiles !== undefined
        ? profile?.mode === "strict" &&
          profile.credentials.orchestrator !== undefined
          ? "orchestrator"
          : "operator"
        : user?.credentials?.orchestrator !== undefined
          ? "orchestrator"
          : user?.credentials?.operator !== undefined
            ? "operator"
            : undefined);
    if (selected === undefined) return undefined;
    if (
      !required &&
      user?.credentials?.[selected] === undefined &&
      user?.authProfiles === undefined
    )
      return undefined;
    const key = `${repo.toLowerCase()}:${selected}`;
    const existing = credentials.get(key);
    if (existing !== undefined) return existing;
    const resolved = commandRole.human
      ? resolveRoleCredential(selected, user, environment)
      : await resolveRepositoryCredential(
          selected,
          user,
          repo,
          base,
          options.cwd,
          environment,
        );
    credentials.set(key, resolved);
    credentialRepositories.set(resolved, repo);
    return resolved;
  };

  const validate = async (
    value: RoleCredential,
    signal?: AbortSignal,
    validationRunner = base,
  ) => {
    if (validated.has(value)) return;
    // A cancelled lane must not poison another lane's in-flight identity check.
    await validateRoleCredential(
      bindRunner(validationRunner, environment, signal),
      value,
      options.cwd,
    );
    if (value.mode === "shared-login") {
      const repo = credentialRepositories.get(value)!;
      const adapter = new GitHubAdapter(
        withRoleCredentials(validationRunner, value),
        repo,
        options.cwd,
      );
      const policy = await resolveDefaultPolicy(adapter);
      if (policy.config.authentication?.mode !== "shared-login") {
        throw new OutcomeError(
          "UNAUTHORIZED",
          "Trusted repository policy does not permit shared-login authentication",
        );
      }
    }
    validated.add(value);
  };

  const roleRunner = (
    role: CredentialRole | undefined,
    required: boolean,
    outerSignal?: AbortSignal,
    worker = false,
  ): ProcessRunner => ({
    async run(request: ProcessRequest) {
      const signal = signalFor(outerSignal, request.signal);
      if (signal?.aborted)
        throw new OutcomeError("COMMAND_FAILED", "Command was cancelled");
      const resolved = await credential(
        role,
        required,
        request.githubRepository,
      );
      if (resolved === undefined)
        return await base.run({
          ...request,
          ...(signal === undefined ? {} : { signal }),
        });
      if (request.githubAuth === true || worker)
        await validate(resolved, signal);
      const processRunner = worker
        ? bindRunner(options.runner, environment, options.signal, true)
        : base;
      return await withRoleCredentials(processRunner, resolved).run({
        ...request,
        ...(signal === undefined ? {} : { signal }),
      });
    },
  });

  const readCredentialExpirations = async (): Promise<
    CredentialExpiration[]
  > => {
    const user = (await loaded())?.config;
    if (user === undefined) return [];
    const repo = await repository(base);
    const project = user.projects.find(
      (project) => project.repository.toLowerCase() === repo.toLowerCase(),
    );
    const profile =
      project?.authProfile === undefined
        ? undefined
        : user.authProfiles?.[project.authProfile];
    const roles = [...pipelineRoles, "operator", "orchestrator"] as const;
    const references =
      profile?.mode === "strict" ? profile.credentials : user.credentials;
    const selections =
      profile?.mode === "shared-login"
        ? [{ roles, actor: profile.actor }]
        : roles.flatMap((role) => {
            const reference = references?.[role];
            return reference === undefined
              ? []
              : [{ roles: [role], actor: reference.actor }];
          });
    return await Promise.all(
      selections.map(async (selection): Promise<CredentialExpiration> => {
        let resolved: RoleCredential | undefined;
        try {
          resolved = await credential(selection.roles[0], true, repo);
        } catch (error) {
          if (
            !(error instanceof OutcomeError) ||
            error.outcome.code !== "UNAUTHORIZED"
          )
            throw error;
        }
        return {
          roles: selection.roles,
          actor: normalizeHandle(selection.actor),
          expiry:
            resolved === undefined
              ? unreadable(
                  "Configured credential is unavailable; check its GitHub login or token environment binding",
                )
              : await readCredentialExpiration(base, resolved, options.cwd),
        };
      }),
    );
  };

  const execute = async (
    args: readonly string[],
    cwd: string,
    role?: CredentialRole,
    required = false,
    signal?: AbortSignal,
  ): Promise<Outcome> => {
    const commandEnvironment = {
      cwd,
      runner: roleRunner(role, required, signal),
      environment,
      readCredentialExpirations,
    };
    return await executeCommand(args, commandEnvironment);
  };

  const repository = async (runner: ProcessRunner): Promise<string> => {
    const repo = await new GitAdapter(runner, options.cwd).remoteRepository();
    if (repo === undefined)
      throw new OutcomeError(
        "BLOCKED",
        "A GitHub origin is required for managed lanes",
      );
    return repo;
  };

  const schedulerDependencies = async (
    readRole?: WorkerRole,
    mode: "managed" | "inspect" | "recover" = "managed",
  ): Promise<SchedulerDependencies> => {
    const localOnly = mode !== "managed";
    if (!localOnly) await credential(readRole ?? "builder", true);
    const runner = localOnly ? base : roleRunner(readRole ?? "builder", true);
    const repo = await repository(runner);
    const runtimePolicy = (await loaded())?.config.runtimePolicy;
    const workerPolicies = new WeakMap<
      RuntimeWorkerRequest,
      Promise<{
        adapter: GitHubAdapter;
        pull: GitHubPullRequest | undefined;
        policy: TrustedPolicy;
      }>
    >();
    const workerPolicy = (request: RuntimeWorkerRequest) => {
      let prepared = workerPolicies.get(request);
      if (prepared === undefined) {
        prepared = (async () => {
          if (localOnly) {
            throw new OutcomeError(
              "UNAUTHORIZED",
              "Local lane inspection cannot prepare workers",
            );
          }
          const adapter = new GitHubAdapter(
            roleRunner(request.role, true, request.signal),
            repo,
            request.cwd,
          );
          const pull =
            request.pr === undefined || request.role === "builder"
              ? undefined
              : await adapter.getPullRequest(request.pr);
          const policy =
            request.role === "builder"
              ? await resolveBuilderPolicy(adapter, request.pr)
              : pull === undefined
                ? await resolveDefaultPolicy(adapter)
                : await resolvePullRequestBasePolicy(adapter, pull);
          return { adapter, pull, policy };
        })();
        workerPolicies.set(request, prepared);
      }
      return prepared;
    };
    return {
      cwd: options.cwd,
      repo,
      ...(runtimePolicy === undefined ? {} : { runtimePolicy }),
      cliPath:
        options.cliPath ?? fileURLToPath(new URL("./bin.js", import.meta.url)),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      runner: {
        async run(request) {
          const role = request.env?.AGENT_PIPELINE_ROLE;
          if (
            role !== undefined &&
            (workerRoles as readonly string[]).includes(role)
          ) {
            if (localOnly)
              throw new OutcomeError(
                "UNAUTHORIZED",
                "Local lane inspection cannot launch workers",
              );
            return await roleRunner(
              role as WorkerRole,
              true,
              undefined,
              true,
            ).run(request);
          }
          return await base.run(request);
        },
      },
      workerConfig: async (request) => {
        return (await workerPolicy(request)).policy.config;
      },
      prepareReading: async (request) => {
        if (request.role !== "builder" && request.role !== "reviewer")
          return undefined;
        const { adapter, pull, policy } = await workerPolicy(request);
        if (!hasRequiredReading(policy.config)) return undefined;
        const issueNumber =
          pull === undefined || request.role === "builder"
            ? request.issue
            : ((await readOperatorLane(adapter, pull, policy.config))?.issue ??
              decodeArtifact(pull.body, "build-record")?.issue);
        if (issueNumber === undefined) {
          throw new OutcomeError(
            "MALFORMED",
            "Review reading requires a trusted pull request issue identity",
          );
        }
        return await prepareRequiredReading({
          policy,
          issue: await adapter.getIssue(issueNumber),
          github: adapter,
          externalRunner: async () => {
            // External data uses the existing target-repository operator login,
            // not a worker's token or an external repository's policy.
            const operator = await credential("operator", true, repo);
            if (operator === undefined)
              throw new OutcomeError(
                "UNAUTHORIZED",
                "Specification reading requires the existing operator credential",
              );
            await validate(operator, request.signal);
            return withRoleCredentials(base, operator);
          },
          cwd: request.cwd,
          stageDirectory: request.stageDirectory,
        });
      },
      execute: async (args, scope) => {
        if (mode === "inspect")
          throw new OutcomeError(
            "UNAUTHORIZED",
            "Local lane inspection cannot make GitHub requests",
          );
        return await execute(args, scope.cwd, scope.role, true, scope.signal);
      },
      retryStage: async (update) => {
        if (localOnly)
          throw new OutcomeError(
            "UNAUTHORIZED",
            "Local lane inspection cannot record stages",
          );
        const resolved = await credential(update.role, true, repo);
        if (resolved === undefined)
          throw new OutcomeError(
            "UNAUTHORIZED",
            "Retry recording requires role credentials",
          );
        // A lane deadline must not cancel persistence of the failed stage.
        const recordingRunner = bindRunner(options.runner, environment);
        await validate(resolved, undefined, recordingRunner);
        const adapter = new GitHubAdapter(
          withRoleCredentials(recordingRunner, resolved),
          repo,
          options.cwd,
        );
        const policy = await resolveDefaultPolicy(adapter);
        await recordRetryStage(adapter, policy.config, update, new Date());
      },
      workerEnvironment: async (role) => {
        if (localOnly)
          throw new OutcomeError(
            "UNAUTHORIZED",
            "Local lane inspection cannot launch workers",
          );
        const resolved = await credential(role, true);
        if (resolved === undefined)
          throw new OutcomeError(
            "UNAUTHORIZED",
            "Managed role credentials are missing",
          );
        return createWorkerEnvironment(resolved, environment);
      },
      ...(localOnly
        ? {}
        : { gitRunner: (role: WorkerRole) => roleRunner(role, true) }),
    };
  };

  try {
    if (options.signal?.aborted) {
      throw new OutcomeError("COMMAND_FAILED", "Command was cancelled");
    }
    if (supervisor || stage || install) {
      if (parsed.positionals.length !== 2) {
        throw new OutcomeError(
          "INVALID_INPUT",
          "This command accepts options, not additional positional arguments",
        );
      }
      if (install) {
        rejectUnknownOptions(parsed, ["runtime", "scope", "dry-run"]);
        const runtime = runtimeOption(parsed, true);
        const scope = requiredOption(parsed, "scope");
        if (scope !== "user" && scope !== "project")
          throw new OutcomeError(
            "INVALID_INPUT",
            "--scope must be user or project",
          );
        const dryRun = booleanOption(parsed, "dry-run");
        if (managed !== undefined)
          throw new OutcomeError(
            "UNAUTHORIZED",
            "Managed workers cannot install integrations",
          );
        const result = await installIntegration(
          {
            runtime,
            scope,
            dryRun,
            cwd: options.cwd,
            home: environment.HOME ?? homedir(),
            cliPath:
              options.cliPath ??
              fileURLToPath(new URL("./bin.js", import.meta.url)),
          },
          { runner: base, environment },
        );
        return success(
          dryRun
            ? "Integration installation planned; no registration changed"
            : "Integration registration verified",
          result,
        );
      }
      if (stage) {
        rejectUnknownOptions(parsed, [
          "role",
          "issue",
          "pr",
          "namespace",
          "runtime",
          "dry-run",
          "timeout-ms",
          "max-ai-credits",
          "model",
          "effort",
        ]);
        const role = requiredOption(parsed, "role");
        if (!(workerRoles as readonly string[]).includes(role))
          throw new OutcomeError(
            "INVALID_INPUT",
            "--role must name one supported worker role",
          );
        const issue = boundedInteger(parsed, "issue");
        const pr = boundedInteger(parsed, "pr");
        if ((issue === undefined) === (pr === undefined))
          throw new OutcomeError(
            "INVALID_INPUT",
            "Supply exactly one of --issue or --pr",
          );
        const namespace = parsed.options.has("namespace")
          ? requiredOption(parsed, "namespace")
          : undefined;
        if (
          namespace !== undefined &&
          (role !== "reviewer" || !/^[a-z][a-z0-9-]{0,62}$/.test(namespace))
        ) {
          throw new OutcomeError(
            "INVALID_INPUT",
            "--namespace is a reviewer-only namespace identifier",
          );
        }
        const runtime = runtimeOption(parsed);
        const modelSelection = parseWorkerModelOverride({
          ...(parsed.options.has("model")
            ? { model: requiredOption(parsed, "model") }
            : {}),
          ...(parsed.options.has("effort")
            ? { effort: requiredOption(parsed, "effort") }
            : {}),
        });
        const dryRun = booleanOption(parsed, "dry-run");
        const timeoutMs = boundedInteger(parsed, "timeout-ms", 86_400_000);
        const maxAiCredits = creditLimit(parsed, runtime);
        if (managed !== undefined)
          throw new OutcomeError(
            "UNAUTHORIZED",
            "Managed workers cannot launch nested role stages",
          );
        const report = await runAgentStage(
          {
            role: role as WorkerRole,
            runtime,
            modelSelection,
            dryRun,
            ...(issue === undefined ? {} : { issue }),
            ...(pr === undefined ? {} : { pr }),
            ...(namespace === undefined ? {} : { namespace }),
            ...(timeoutMs === undefined ? {} : { timeoutMs }),
            ...(maxAiCredits === undefined ? {} : { maxAiCredits }),
            ...(options.signal === undefined ? {} : { signal: options.signal }),
          },
          await schedulerDependencies(role as WorkerRole),
        );
        if (report.observation.phase === "waiting") {
          return new OutcomeError(
            "RATE_LIMITED",
            "Role stage is waiting for the GitHub rate limit to reset; delivery is not asserted",
            { ...report, resetAt: report.observation.resetAt },
          ).outcome;
        }
        if (report.execution === "failed" || laneFailed(report.observation)) {
          return new OutcomeError(
            report.observation.error?.code === "OUTPUT_LIMIT"
              ? "OUTPUT_LIMIT"
              : "COMMAND_FAILED",
            `Role stage failed; delivery is not asserted${report.observation.error === undefined ? "" : `: ${report.observation.error.message}`}`,
            report,
          ).outcome;
        }
        if (role === "builder" && report.delivery === "committed-unpushed") {
          return new OutcomeError(
            "BUILD_PUSH_REQUIRED",
            "Repair commits remain local and are not delivered. Resume the managed builder stage to prepare, freshly verify, push and publish evidence for the descendant head",
            report,
          ).outcome;
        }
        if (
          role === "builder" &&
          report.execution === "completed" &&
          report.delivery === "not-asserted"
        ) {
          return new OutcomeError(
            "COMMAND_FAILED",
            "Builder produced no change: no new commit on the lane branch and no new or updated pull request head was observed",
            report,
          ).outcome;
        }
        return success(
          `Role stage ${report.execution}; delivery is not asserted`,
          report,
        );
      }
      if (action === "inspect") {
        rejectUnknownOptions(parsed, []);
        if (managed !== undefined)
          throw new OutcomeError(
            "UNAUTHORIZED",
            "Managed workers cannot inspect supervisor state",
          );
        const lanes = await inspectManagedLanes(
          await schedulerDependencies(undefined, "inspect"),
          { localOnly: true },
        );
        return success(
          "Local managed-lane scan completed; GitHub claims were not read",
          { lanes, claimsRead: false },
        );
      }
      if (action === "recover") {
        rejectUnknownOptions(parsed, ["issue"]);
        const issue = boundedInteger(parsed, "issue");
        if (issue === undefined)
          throw new OutcomeError("INVALID_INPUT", "--issue is required");
        if (managed !== undefined)
          throw new OutcomeError(
            "UNAUTHORIZED",
            "Managed workers cannot recover supervisor locks",
          );
        const recovery = await recoverManagedLane(
          issue,
          await schedulerDependencies(undefined, "recover"),
        );
        return success(
          recovery.lock === "recovered"
            ? "Abandoned local lane lock recovered; no worker was launched"
            : "No local lane lock is held; no worker was launched",
          { issue, ...recovery },
        );
      }
      rejectUnknownOptions(parsed, [
        "issue",
        "runtime",
        "concurrency",
        "max-steps",
        "timeout-ms",
        "worker-timeout-ms",
        "max-ai-credits",
        "dry-run",
      ]);
      const issues = issueList(parsed);
      const runtime = runtimeOption(parsed);
      const concurrency =
        boundedInteger(parsed, "concurrency", maximumConcurrency) ?? 1;
      const maxSteps = boundedInteger(parsed, "max-steps", 100) ?? 12;
      const timeoutMs =
        boundedInteger(parsed, "timeout-ms", 86_400_000) ?? 3_600_000;
      const workerTimeoutMs =
        boundedInteger(parsed, "worker-timeout-ms", 86_400_000) ?? 900_000;
      const maxAiCredits = creditLimit(parsed, runtime);
      const dryRun = booleanOption(parsed, "dry-run");
      if (managed !== undefined)
        throw new OutcomeError(
          "UNAUTHORIZED",
          "Managed workers cannot launch a supervisor",
        );
      const dependencies = await schedulerDependencies("builder");
      const credentialHealth = credentialExpirationReport(
        await readCredentialExpirations(),
      );
      for (const warning of credentialHealth.warnings)
        process.stderr.write(`WARNING: ${warning}\n`);
      const report = await operateRun(
        {
          issues,
          runtime,
          concurrency,
          maxSteps,
          timeoutMs,
          workerTimeoutMs,
          dryRun,
          ...(maxAiCredits === undefined ? {} : { maxAiCredits }),
          ...(options.signal === undefined ? {} : { signal: options.signal }),
        },
        dependencies,
      );
      const failures = report.lanes.filter(laneFailed).length;
      const parked = report.lanes.filter(
        (lane) => lane.status === "parked",
      ).length;
      const missingWorktree = report.lanes.find((lane) => {
        const error = lane.error;
        return (
          error?.code === "NOT_FOUND" &&
          error.data !== null &&
          typeof error.data === "object" &&
          "kind" in error.data &&
          error.data.kind === "missing-lane-worktree"
        );
      });
      if (missingWorktree?.error !== undefined) {
        return new OutcomeError("NOT_FOUND", missingWorktree.error.message, {
          ...report,
          ...credentialHealth,
        }).outcome;
      }
      return success(
        `Supervisor scan completed: ${failures} lane failures, ${parked} parked; inspect individual lane outcomes`,
        {
          ...report,
          ...credentialHealth,
          ...(maxAiCredits === undefined
            ? {}
            : {
                creditBudget: { scope: "per-worker", maxAiCredits },
              }),
        },
      );
    }

    const selected = commandRole;
    if (managed !== undefined) {
      if (!(pipelineRoles as readonly string[]).includes(managed))
        throw new OutcomeError("UNAUTHORIZED", "Unknown managed worker role");
      if (
        selected.human ||
        (selected.protected &&
          selected.role !== undefined &&
          selected.role !== managed)
      ) {
        throw new OutcomeError(
          "UNAUTHORIZED",
          "Managed workers cannot assume another role or human authority",
        );
      }
      await enforceManagedPolicy(argv, managed, environment);
    }
    const result = await execute(
      argv,
      options.cwd,
      (managed as CredentialRole | undefined) ?? selected.role,
      managed !== undefined || selected.required === true,
    );
    if (managed !== undefined)
      await credential(managed as CredentialRole, true);
    return result;
  } catch (error) {
    let redacted = error;
    for (const resolved of credentials.values())
      redacted = redactCredentialError(redacted, resolved);
    throw redacted;
  }
}

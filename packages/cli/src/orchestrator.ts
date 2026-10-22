import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  booleanOption,
  integerOption,
  listOption,
  option,
  rejectUnknownOptions,
  requiredOption,
  type ParsedArguments,
} from "./args.js";
import {
  decisionStatuses,
  decisionFilename,
  distinctDecisions,
  nextDecisionId,
  readCorpus,
  renderDecision,
  resolveCorpusLocations,
  scopeDecision,
  type DecisionRecord,
  type DecisionStatus,
  type DecisionTier,
} from "./decisions.js";
import {
  classifyLane,
  claimBearing,
  countPhases,
  headline,
  lanePhases,
  phaseOf,
  summarise,
  type Board,
  type BoardLane,
  type BoardProject,
  type BoardUnreachable,
} from "./board.js";
import { resolveClaimState } from "./claims.js";
import {
  assertedDigest,
  compareGround,
  handoffHolder,
  handoffSections,
  parseAsserted,
  renderHandoffClaim,
  renderPack,
  selectHandoffClaim,
  selectPack,
} from "./handoff.js";
import { OutcomeError, success, type Outcome } from "./outcome.js";
import {
  findProject,
  loadUserConfig,
  normalizeHandle,
  userConfigJsonSchema,
  userConfigPath,
  type UserConfig,
} from "./user-config.js";
import type { GitHubAdapter, GitHubPullRequest } from "./github.js";
import type { TrustedPolicy } from "./policy.js";
import type { GitAdapter } from "./git.js";
import type { Clock } from "./claims.js";
import { decodeArtifact, type HandoffPack } from "./artifacts.js";
import { readLaneSpend } from "./spend.js";
import { unreadable } from "./reading.js";

/**
 * The subset of the command context the orchestrator verbs need. Declared here
 * rather than imported so this module never depends on the command monolith.
 */
export interface OrchestratorContext {
  cwd: string;
  clock: Clock;
  git: GitAdapter;
  environment?: Readonly<Record<string, string | undefined>>;
}

export interface OrchestratorGitHub {
  adapter: GitHubAdapter;
  policy: TrustedPolicy;
}

/**
 * Policy is resolved lazily for aliases, spend and the deeper claim read.
 */
export interface BoardAccess {
  adapter: GitHubAdapter;
  policy: () => Promise<TrustedPolicy>;
}

function planned(message: string, data: unknown): Outcome {
  return success(`${message} (dry run)`, data);
}

export function reasonOf(error: unknown): string {
  if (error instanceof OutcomeError) {
    return `${error.outcome.code}: ${error.outcome.message}`;
  }
  return error instanceof Error ? error.message : String(error);
}

export interface ProjectTarget {
  repository: string;
  initiative?: string;
}

/**
 * Which repositories a cross-project read covers: the one named, else the
 * registry, else the local origin. Shared so every cross-project verb reads
 * the same population.
 */
export async function resolveProjectTargets(
  commandContext: OrchestratorContext,
  requested: string | undefined,
  userConfig: UserConfig | undefined,
): Promise<ProjectTarget[]> {
  if (requested !== undefined) {
    const registered = userConfig && findProject(userConfig, requested);
    return [
      {
        repository: requested,
        ...(registered?.initiative === undefined
          ? {}
          : { initiative: registered.initiative }),
      },
    ];
  }
  if (userConfig !== undefined && userConfig.projects.length > 0) {
    return userConfig.projects.map((project) => ({
      repository: project.repository,
      ...(project.initiative === undefined
        ? {}
        : { initiative: project.initiative }),
    }));
  }
  const local = await commandContext.git.remoteRepository();
  if (local === undefined) {
    throw new OutcomeError(
      "BLOCKED",
      "No project registry and no GitHub origin remote to fall back on",
      {
        remedy:
          "Register projects in the user configuration, or run inside a repository with a GitHub origin",
      },
    );
  }
  return [{ repository: local }];
}

export async function readLaneClaims(
  adapter: GitHubAdapter,
  issue: number,
  policy: TrustedPolicy,
  now: Date,
) {
  return resolveClaimState(
    await adapter.listIssueComments(issue),
    issue,
    policy.config,
    policy.commitSha,
    policy.configDigest,
    now,
  );
}

/**
 * Enumerates lane state over one or many repositories.
 *
 * Two readers, one verb: the operator reads it to observe, and the orchestrator
 * reads it to choose what to drive. That is deliberate — a driver picking work
 * from a different derivation than the one its operator is watching gives two
 * answers to one question.
 */
export async function commandBoard(
  commandContext: OrchestratorContext,
  parsed: ParsedArguments,
  /**
   * Policy is lazy: unmanaged repositories still appear even when spend or
   * claim details cannot be read.
   */
  resolveProject: (repository: string) => Promise<BoardAccess>,
): Promise<Outcome> {
  rejectUnknownOptions(parsed, ["project", "claims", "phase"]);
  const withClaims = booleanOption(parsed, "claims");
  const phaseFilter = option(parsed, "phase");
  if (
    phaseFilter !== undefined &&
    !(lanePhases as readonly string[]).includes(phaseFilter)
  ) {
    throw new OutcomeError(
      "INVALID_INPUT",
      `Option --phase must be one of: ${lanePhases.join(", ")}`,
    );
  }

  const userConfig = (await loadUserConfig(commandContext.environment))?.config;
  const targets = await resolveProjectTargets(
    commandContext,
    option(parsed, "project"),
    userConfig,
  );

  const projects: BoardProject[] = [];
  const unreachable: BoardUnreachable[] = [];

  for (const target of targets) {
    try {
      const { adapter, policy } = await resolveProject(target.repository);
      const resources = await adapter.listOpenIssueResources();
      let resolvedPolicy: TrustedPolicy | undefined;
      const lanes: BoardLane[] = [];
      for (const resource of resources) {
        let classification = classifyLane(resource.labels);
        if (
          classification.kind === "malformed" &&
          resource.labels.filter((label) => label.startsWith("status:"))
            .length === 1
        ) {
          const originalReason = classification.reason;
          try {
            resolvedPolicy ??= await policy();
            classification = classifyLane(
              resource.labels,
              resolvedPolicy.config.lifecycle?.statusAliases,
            );
          } catch (error) {
            classification = {
              kind: "malformed",
              reason: `${originalReason}; status alias policy unreadable: ${reasonOf(error)}`,
            };
          }
        }
        const lane: BoardLane = {
          number: resource.number,
          title: resource.title,
          kind: resource.isPullRequest ? "pull-request" : "issue",
          state:
            classification.kind === "state"
              ? classification.state
              : classification.kind,
          phase: phaseOf(classification),
          ...(resource.url === undefined ? {} : { url: resource.url }),
          ...(classification.kind === "malformed"
            ? { defect: classification.reason }
            : {}),
        };
        if (classification.kind === "state" || resource.isPullRequest) {
          try {
            resolvedPolicy ??= await policy();
            let issue = resource.number;
            if (resource.isPullRequest) {
              const pull = await adapter.getPullRequest(resource.number);
              const build = decodeArtifact(pull.body, "build-record");
              if (build === undefined) {
                throw new OutcomeError(
                  "NOT_FOUND",
                  "Pull request has no lane build record",
                );
              }
              if (
                build.builder !== pull.author ||
                !resolvedPolicy.config.roles.builders.includes(pull.author)
              ) {
                throw new OutcomeError(
                  "UNAUTHORIZED",
                  "Pull request lane identity is not trusted",
                );
              }
              issue = build.issue;
            }
            lane.spend = await readLaneSpend(
              adapter,
              issue,
              resolvedPolicy.config,
            );
          } catch (error) {
            lane.spend = unreadable(reasonOf(error));
          }
        }
        if (withClaims && claimBearing(classification)) {
          // Bounded on purpose: only a lane whose state could legitimately hold
          // a claim is worth an extra read per lane, and the policy behind it is
          // fetched once per project rather than once per lane.
          resolvedPolicy ??= await policy();
          const state = await readLaneClaims(
            adapter,
            resource.number,
            resolvedPolicy,
            commandContext.clock.now(),
          );
          lane.claim =
            state.live.length > 0
              ? "live"
              : state.lapsed.length > 0
                ? "abandoned"
                : "none";
          const holder = state.live[0] ?? state.lapsed[0];
          if (holder !== undefined) lane.claimant = holder.actor;
        }
        lanes.push(lane);
      }
      const visible =
        phaseFilter === undefined
          ? lanes
          : lanes.filter((lane) => lane.phase === phaseFilter);
      projects.push({
        repository: target.repository,
        ...(target.initiative === undefined
          ? {}
          : { initiative: target.initiative }),
        lanes: visible,
        counts: countPhases(lanes),
      });
    } catch (error) {
      // A repository that could not be read is recorded as unread. It is never
      // pushed into `projects` with zero lanes.
      unreachable.push({
        repository: target.repository,
        ...(target.initiative === undefined
          ? {}
          : { initiative: target.initiative }),
        reason: reasonOf(error),
      });
    }
  }

  const board: Board = {
    projects,
    unreachable,
    claimsRead: withClaims,
    summary: summarise(projects, unreachable),
  };
  return success(headline(board), board);
}

async function repoRoot(
  commandContext: OrchestratorContext,
): Promise<string | undefined> {
  try {
    return await commandContext.git.root();
  } catch {
    return undefined;
  }
}

/**
 * The derivable half of a handoff, read from git and the board and never from
 * anything a session says. `branch` is omitted on a detached HEAD and `headSha`
 * when the ref cannot be read, so an absent field means "not derivable here"
 * rather than a value someone asserted.
 */
async function provenGround(
  commandContext: OrchestratorContext,
  issueState: string,
  issueLabels: string[],
  pr: GitHubPullRequest | undefined,
  requiredLocal = { branch: false, headSha: false },
) {
  let branch: string | undefined;
  let headSha: string | undefined;
  try {
    const current = await commandContext.git.branch();
    branch = current === "" ? undefined : current;
  } catch (error) {
    if (requiredLocal.branch) throw error;
    branch = undefined;
  }
  try {
    headSha = await commandContext.git.headSha();
  } catch (error) {
    if (requiredLocal.headSha) throw error;
    headSha = undefined;
  }
  return {
    issueState,
    issueLabels,
    ...(pr === undefined
      ? {}
      : {
          pr: {
            number: pr.number,
            state: pr.state,
            isDraft: pr.isDraft,
            headSha: pr.headSha,
          },
        }),
    ...(branch === undefined ? {} : { branch }),
    ...(headSha === undefined ? {} : { headSha }),
    treeClean: await commandContext.git.isClean(),
  };
}

async function corpora(
  commandContext: OrchestratorContext,
  userConfig: UserConfig | undefined,
): Promise<{
  locations: Awaited<ReturnType<typeof resolveCorpusLocations>>;
  records: DecisionRecord[];
}> {
  const root = await repoRoot(commandContext);
  const locations = await resolveCorpusLocations({
    ...(root === undefined ? {} : { repoRoot: root }),
    ...(userConfig === undefined ? {} : { userConfig }),
    ...(commandContext.environment === undefined
      ? {}
      : { environment: commandContext.environment }),
  });
  const global = await readCorpus(locations.global, "global");
  const project =
    locations.project === undefined
      ? []
      : await readCorpus(locations.project, "project");
  return { locations, records: [...global, ...project] };
}

function recordSummary(record: DecisionRecord) {
  return {
    id: record.id,
    title: record.title,
    status: record.status,
    date: record.date,
    tier: record.tier,
    tags: record.tags,
    path: record.path,
    ...(record.supersededBy === undefined
      ? {}
      : { supersededBy: record.supersededBy }),
  };
}

export async function commandDecide(
  commandContext: OrchestratorContext,
  parsed: ParsedArguments,
  verb: string,
): Promise<Outcome> {
  const userConfig = (await loadUserConfig(commandContext.environment))?.config;

  if (verb === "scope") {
    rejectUnknownOptions(parsed, ["portable"]);
    const portable = option(parsed, "portable");
    if (portable === undefined) {
      throw new OutcomeError(
        "INVALID_INPUT",
        "Answer the routing test with --portable true|false",
        {
          question: "Would this decision still be true on a different project?",
        },
      );
    }
    return success(
      "Decision tier resolved",
      scopeDecision(portable === "true"),
    );
  }

  if (verb === "list") {
    rejectUnknownOptions(parsed, ["tier", "status", "tag"]);
    const { locations, records } = await corpora(commandContext, userConfig);
    const tier = option(parsed, "tier");
    if (tier !== undefined && tier !== "global" && tier !== "project") {
      throw new OutcomeError(
        "INVALID_INPUT",
        "Option --tier must be global or project",
      );
    }
    const statusFilter = option(parsed, "status");
    if (
      statusFilter !== undefined &&
      !(decisionStatuses as readonly string[]).includes(statusFilter)
    ) {
      throw new OutcomeError(
        "INVALID_INPUT",
        `Option --status must be one of: ${decisionStatuses.join(", ")}`,
      );
    }
    const tags = listOption(parsed, "tag");
    const filtered = records.filter(
      (record) =>
        (tier === undefined || record.tier === tier) &&
        (statusFilter === undefined || record.status === statusFilter) &&
        (tags.length === 0 || tags.some((tag) => record.tags.includes(tag))),
    );
    const decisions =
      tier === undefined ? await distinctDecisions(filtered) : filtered;
    return success("Decision corpus listed", {
      global: locations.global,
      globalSource: locations.globalSource,
      project: locations.project ?? null,
      count: decisions.length,
      decisions: decisions.map(recordSummary),
    });
  }

  if (verb === "show") {
    rejectUnknownOptions(parsed, ["id", "tier"]);
    const wanted = requiredOption(parsed, "id").padStart(4, "0");
    const { records } = await corpora(commandContext, userConfig);
    const tier = option(parsed, "tier");
    const matches = await distinctDecisions(
      records.filter(
        (record) =>
          record.id === wanted && (tier === undefined || record.tier === tier),
      ),
    );
    if (matches.length === 0) {
      throw new OutcomeError("NOT_FOUND", `No decision with id ${wanted}`);
    }
    if (matches.length > 1) {
      // Same-id rulings with different contents still require an explicit tier.
      throw new OutcomeError(
        "CONFLICT",
        `Decision id ${wanted} exists in both tiers; disambiguate with --tier`,
        { candidates: matches.map(recordSummary) },
      );
    }
    const record = matches[0]!;
    return success("Decision read", {
      ...recordSummary(record),
      text: await readFile(record.path, "utf8"),
    });
  }

  if (verb === "next") {
    rejectUnknownOptions(parsed, ["tier"]);
    const tier = (option(parsed, "tier") ?? "global") as DecisionTier;
    if (tier !== "global" && tier !== "project") {
      throw new OutcomeError(
        "INVALID_INPUT",
        "Option --tier must be global or project",
      );
    }
    const { locations, records } = await corpora(commandContext, userConfig);
    if (tier === "project" && locations.project === undefined) {
      throw new OutcomeError(
        "NOT_FOUND",
        "No repository is in scope, so there is no project corpus",
      );
    }
    const scoped = records.filter((record) => record.tier === tier);
    return success("Next decision id allocated", {
      tier,
      directory: tier === "global" ? locations.global : locations.project,
      id: nextDecisionId(scoped),
      highest: scoped.at(-1)?.id ?? null,
    });
  }

  if (verb === "record") {
    rejectUnknownOptions(parsed, [
      "tier",
      "title",
      "status",
      "decides",
      "context",
      "context-file",
      "decision",
      "decision-file",
      "consequences",
      "consequences-file",
      "tag",
      "id",
      "dry-run",
    ]);
    const tier = (option(parsed, "tier") ?? "global") as DecisionTier;
    if (tier !== "global" && tier !== "project") {
      throw new OutcomeError(
        "INVALID_INPUT",
        "Option --tier must be global or project",
      );
    }
    const title = requiredOption(parsed, "title");
    const status = (option(parsed, "status") ?? "proposed") as DecisionStatus;
    if (!(decisionStatuses as readonly string[]).includes(status)) {
      throw new OutcomeError(
        "INVALID_INPUT",
        `Option --status must be one of: ${decisionStatuses.join(", ")}`,
      );
    }
    const decides = requiredOption(parsed, "decides");
    const sections = await Promise.all(
      (["context", "decision", "consequences"] as const).map(async (name) => {
        const inline = option(parsed, name);
        const fromFile = option(parsed, `${name}-file`);
        if (inline !== undefined && fromFile !== undefined) {
          throw new OutcomeError(
            "INVALID_INPUT",
            `Supply either --${name} or --${name}-file, never both`,
          );
        }
        if (fromFile !== undefined) {
          return (
            await readFile(path.resolve(commandContext.cwd, fromFile), "utf8")
          ).trim();
        }
        if (inline === undefined) {
          throw new OutcomeError(
            "INVALID_INPUT",
            `Missing required option --${name} or --${name}-file`,
          );
        }
        return inline.trim();
      }),
    );
    const [contextText, decisionText, consequencesText] = sections;
    if (consequencesText === "") {
      throw new OutcomeError(
        "INVALID_INPUT",
        "Consequences may not be empty; a decision with no recorded cost has not been thought through",
      );
    }
    const { locations, records } = await corpora(commandContext, userConfig);
    const directory = tier === "global" ? locations.global : locations.project;
    if (directory === undefined) {
      throw new OutcomeError(
        "NOT_FOUND",
        "No repository is in scope, so there is no project corpus",
      );
    }
    const scoped = records.filter((record) => record.tier === tier);
    const id = (option(parsed, "id") ?? nextDecisionId(scoped)).padStart(
      4,
      "0",
    );
    if (scoped.some((record) => record.id === id)) {
      throw new OutcomeError(
        "CONFLICT",
        `Decision id ${id} already exists in the ${tier} corpus`,
      );
    }
    const filename = decisionFilename(id, title);
    const target = path.join(directory, filename);
    const text = renderDecision({
      id,
      title,
      status,
      date: commandContext.clock.now().toISOString().slice(0, 10),
      tags: listOption(parsed, "tag"),
      decides,
      context: contextText!,
      decision: decisionText!,
      consequences: consequencesText!,
    });
    if (booleanOption(parsed, "dry-run")) {
      return planned("Decision record", { tier, id, path: target, text });
    }
    await mkdir(directory, { recursive: true });
    await writeFile(target, text, { flag: "wx" });
    return success("Decision recorded", {
      tier,
      id,
      path: target,
      status,
      remedy:
        tier === "global"
          ? "Open a pull request against the pipeline repository; the ruling is global once it merges"
          : "Commit it with the change it governs",
    });
  }

  throw new OutcomeError("INVALID_INPUT", `Unknown decide verb: ${verb}`);
}

export async function commandConfigUser(
  commandContext: OrchestratorContext,
  parsed: ParsedArguments,
): Promise<Outcome> {
  rejectUnknownOptions(parsed, ["schema"]);
  if (booleanOption(parsed, "schema")) {
    return success("User configuration JSON Schema", userConfigJsonSchema);
  }
  const target = userConfigPath(commandContext.environment);
  const loaded = await loadUserConfig(commandContext.environment);
  if (loaded === undefined) {
    // Absent is a proven negative, reported as one. The pipeline runs without
    // user configuration, so this is not a failure.
    return success("No user configuration is present", {
      path: target,
      present: false,
      orchestrator: null,
      projects: [],
    });
  }
  return success("User configuration is valid", {
    path: loaded.path,
    present: true,
    orchestrator: normalizeHandle(loaded.config.orchestrator),
    globalDecisions: loaded.config.globalDecisions ?? null,
    projects: loaded.config.projects,
  });
}

function trustedActors(policy: TrustedPolicy): Set<string> {
  return new Set([
    ...Object.values(policy.config.roles).flat(),
    ...policy.config.github.humanApprovers,
  ]);
}

/**
 * Finds the open pull request that DECLARES it closes this issue. Matched on the
 * listing's own bodies so the full pull request is fetched at most once: a
 * per-candidate fetch made this an N+1 read of every open pull request.
 */
async function linkedPullRequest(
  adapter: GitHubAdapter,
  issue: number,
): Promise<GitHubPullRequest | undefined> {
  const closing = new RegExp(
    `\\b(clos(?:e|es|ed)|fix(?:es|ed)?|resolv(?:e|es|ed))\\s+#${issue}\\b`,
    "i",
  );
  const resources = await adapter.listOpenIssueResources();
  const candidate = resources.find(
    (resource) => resource.isPullRequest && closing.test(resource.body),
  );
  return candidate === undefined
    ? undefined
    : await adapter.getPullRequest(candidate.number);
}

export async function commandHandoff(
  commandContext: OrchestratorContext,
  parsed: ParsedArguments,
  verb: string,
  resolve: () => Promise<OrchestratorGitHub>,
): Promise<Outcome> {
  if (verb === "capture") {
    rejectUnknownOptions(parsed, ["issue"]);
    const issueNumber = integerOption(parsed, "issue");
    const { adapter, policy } = await resolve();
    const issue = await adapter.getIssue(issueNumber);
    const pr = await linkedPullRequest(adapter, issueNumber);
    const proven = await provenGround(
      commandContext,
      issue.state,
      issue.labels,
      pr,
    );
    return success("Handoff ground captured", {
      issue: issueNumber,
      proven,
      policySha: policy.commitSha,
      sections: handoffSections,
      remedy:
        "Write the five asserted sections, then seal with `handoff seal --issue <n> --asserted-file <path>`",
    });
  }

  if (verb === "seal") {
    rejectUnknownOptions(parsed, [
      "issue",
      "asserted-file",
      "dry-run",
      "declare-unreachable",
    ]);
    const issueNumber = integerOption(parsed, "issue");
    const assertedFile = requiredOption(parsed, "asserted-file");
    const asserted = parseAsserted(
      await readFile(path.resolve(commandContext.cwd, assertedFile), "utf8"),
    );
    const { adapter, policy } = await resolve();
    const actor = await adapter.currentActor();
    const issue = await adapter.getIssue(issueNumber);
    const pr = await linkedPullRequest(adapter, issueNumber);
    const proven = await provenGround(
      commandContext,
      issue.state,
      issue.labels,
      pr,
      { branch: false, headSha: true },
    );
    const paths = await commandContext.git.trackedDirtyPaths();
    const headSha = proven.headSha;
    if (headSha === undefined) {
      throw new OutcomeError("UNKNOWN", "Handoff head was not derived");
    }
    const unreachable: NonNullable<HandoffPack["proven"]["unreachable"]> = [];
    if (paths.length > 0) {
      unreachable.push({ reason: "uncommitted-tracked-files", paths });
    }
    if (
      !(await commandContext.git.isCommitOnRemote(policy.repository, headSha))
    ) {
      unreachable.push({ reason: "head-not-on-remote", commit: headSha });
    }
    if (
      unreachable.length > 0 &&
      !booleanOption(parsed, "declare-unreachable")
    ) {
      throw new OutcomeError(
        "BLOCKED",
        "Handoff references work a successor cannot reach",
        {
          paths,
          headSha,
          unreachable,
          remedy:
            "Commit and push the work, or use --declare-unreachable to record the loss",
        },
      );
    }
    const pack = {
      version: 1 as const,
      kind: "handoff" as const,
      issue: issueNumber,
      actor,
      createdAt: commandContext.clock.now().toISOString(),
      proven: {
        ...proven,
        ...(unreachable.length === 0 ? {} : { unreachable }),
      },
      assertedDigest: assertedDigest(asserted),
      policySha: policy.commitSha,
      configDigest: policy.configDigest,
    };
    const body = renderPack(pack, asserted);
    if (booleanOption(parsed, "dry-run")) {
      return planned("Handoff seal", { issue: issueNumber, pack, body });
    }
    const comment = await adapter.postComment(issueNumber, body);
    const readBack = selectPack(
      await adapter.listIssueComments(issueNumber),
      issueNumber,
      trustedActors(policy),
    );
    if (readBack === undefined || readBack.comment.id !== comment.id) {
      throw new OutcomeError("UNKNOWN", "Handoff pack failed read-back", {
        posted: comment.id,
      });
    }
    if (!readBack.assertedIntact) {
      throw new OutcomeError(
        "UNKNOWN",
        "Handoff pack read back with an asserted half that does not match its digest",
      );
    }
    return success("Handoff sealed", {
      issue: issueNumber,
      commentId: comment.id,
      issueUrl: issue.url ?? null,
      assertedDigest: pack.assertedDigest,
    });
  }

  if (verb === "read") {
    rejectUnknownOptions(parsed, ["issue"]);
    const issueNumber = integerOption(parsed, "issue");
    const { adapter, policy } = await resolve();
    const trusted = trustedActors(policy);
    const comments = await adapter.listIssueComments(issueNumber);
    const selected = selectPack(comments, issueNumber, trusted);
    if (selected === undefined) {
      const untrusted = comments.filter(
        (comment) =>
          comment.body.includes("<!-- agent-pipeline:handoff:v1\n") &&
          !trusted.has(comment.author),
      );
      // A pack from an unvouched author is DISREGARDED, and saying so is the
      // point: reporting it as "no pack" would hide that someone tried to hand
      // this lane a premise.
      return success("No trusted handoff pack is present", {
        issue: issueNumber,
        present: false,
        state: "none",
        holder: null,
        disregarded: untrusted.map((comment) => ({
          commentId: comment.id,
          author: comment.author,
          reason: "author is not a declared actor in the trusted policy",
        })),
      });
    }
    const claim = selectHandoffClaim(comments, selected, trusted);
    const sealed = selected.pack.proven;
    const issue = await adapter.getIssue(issueNumber);
    // Read the sealed PR by identity: an open-only search loses merged work.
    const pr =
      sealed.pr === undefined
        ? await linkedPullRequest(adapter, issueNumber)
        : await adapter.getPullRequest(sealed.pr.number);
    const current = await provenGround(
      commandContext,
      issue.state,
      issue.labels,
      pr,
      {
        branch: sealed.branch !== undefined,
        headSha: sealed.headSha !== undefined,
      },
    );
    const branchExists =
      sealed.branch === undefined
        ? undefined
        : await commandContext.git.remoteBranchExists(
            policy.repository,
            sealed.branch,
          );
    const prFinished =
      sealed.pr?.state.toLowerCase() === "open" &&
      pr !== undefined &&
      (["closed", "merged"].includes(pr.state.toLowerCase()) ||
        pr.mergedAt != null);
    return success("Handoff pack read", {
      issue: issueNumber,
      present: true,
      state: claim === undefined ? "sealed" : "claimed",
      holder: claim === undefined ? null : handoffHolder(claim),
      author: selected.pack.actor,
      createdAt: selected.pack.createdAt,
      commentId: selected.comment.id,
      proven: selected.pack.proven,
      current,
      ...compareGround(sealed, current),
      remoteBranch: {
        current: branchExists ?? null,
      },
      nextActStale: prFinished || branchExists === false,
      provenPolicySha: selected.pack.policySha,
      stalePolicy: selected.pack.policySha !== policy.commitSha,
      assertedIntact: selected.assertedIntact,
      asserted: selected.asserted ?? null,
      trust:
        "The proven half is the sealed snapshot; current is re-derived at read time. Inspect drift and notComparable before acting. The asserted half is a previous session's belief to re-verify; this pack authorises nothing.",
    });
  }

  if (verb === "claim") {
    rejectUnknownOptions(parsed, ["issue", "nonce"]);
    const issueNumber = integerOption(parsed, "issue");
    const nonce = requiredOption(parsed, "nonce");
    if (nonce.length !== 8 || !/^[0-9a-f]{8}$/.test(nonce)) {
      throw new OutcomeError(
        "INVALID_INPUT",
        "--nonce must be exactly eight lowercase hex characters",
      );
    }
    const { adapter, policy } = await resolve();
    const trusted = trustedActors(policy);
    const comments = await adapter.listIssueComments(issueNumber);
    const selected = selectPack(comments, issueNumber, trusted);
    if (selected === undefined) {
      throw new OutcomeError(
        "NOT_FOUND",
        "No trusted sealed handoff pack is present",
        {
          issue: issueNumber,
        },
      );
    }
    const conflict = (
      claim: NonNullable<ReturnType<typeof selectHandoffClaim>>,
    ) => {
      const holder = handoffHolder(claim);
      return new OutcomeError(
        "CONFLICT",
        `Handoff pack is held by ${holder.actor} with nonce ${holder.nonce}, claimed at ${holder.createdAt}`,
        { issue: issueNumber, packCommentId: selected.comment.id, holder },
      );
    };
    const existing = selectHandoffClaim(comments, selected, trusted);
    if (existing !== undefined) {
      if (existing.claim.nonce !== nonce) throw conflict(existing);
      return success("Handoff claim resumed", {
        issue: issueNumber,
        packCommentId: selected.comment.id,
        state: "claimed",
        holder: handoffHolder(existing),
        resumed: true,
      });
    }
    const actor = await adapter.currentActor();
    if (!trusted.has(actor)) {
      throw new OutcomeError(
        "UNAUTHORIZED",
        "Handoff claimant is not a declared actor in the trusted policy",
        { actor },
      );
    }
    const claim = {
      version: 1 as const,
      kind: "handoff-claim" as const,
      issue: issueNumber,
      packCommentId: selected.comment.id,
      actor,
      nonce,
      createdAt: commandContext.clock.now().toISOString(),
    };
    const comment = await adapter.postComment(
      issueNumber,
      renderHandoffClaim(claim),
    );
    const currentComments = await adapter.listIssueComments(issueNumber);
    const currentPack = selectPack(currentComments, issueNumber, trusted);
    if (currentPack?.comment.id !== selected.comment.id) {
      throw new OutcomeError(
        "STALE",
        "The latest handoff pack changed while claiming",
        {
          posted: comment.id,
          packCommentId: selected.comment.id,
          currentPackCommentId: currentPack?.comment.id ?? null,
        },
      );
    }
    const readBack = selectHandoffClaim(currentComments, currentPack, trusted);
    if (readBack === undefined) {
      throw new OutcomeError("UNKNOWN", "Handoff claim failed read-back", {
        posted: comment.id,
      });
    }
    if (readBack.claim.nonce !== nonce) throw conflict(readBack);
    return success("Handoff claimed", {
      issue: issueNumber,
      packCommentId: selected.comment.id,
      state: "claimed",
      holder: handoffHolder(readBack),
      resumed: readBack.comment.id !== comment.id,
    });
  }

  throw new OutcomeError("INVALID_INPUT", `Unknown handoff verb: ${verb}`);
}

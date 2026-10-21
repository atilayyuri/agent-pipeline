import {
  decodeArtifact,
  encodeArtifact,
  RetryStageSchema,
  type RetryStage,
} from "./artifacts.js";
import { resolveClaimState, type ClaimState } from "./claims.js";
import { configDigest, type PipelineConfig } from "./config.js";
import type {
  GitHubAdapter,
  GitHubComment,
  GitHubPullRequest,
} from "./github.js";
import { failureFromUnknown, OutcomeError } from "./outcome.js";
import { present, unreadable, type Reading } from "./reading.js";
import type { WorkerUsage } from "./usage.js";
import {
  operatorLaneForIssue,
  operatorLaneForPullRequest,
} from "./operator-lanes.js";

export interface RetryBudget {
  issue: number;
  repairRounds: { used: number; limit: number };
  machineryLaps: { used: number; limit: number };
}

export type RetryStageUpdate = Pick<
  RetryStage,
  "issue" | "stageId" | "role" | "status" | "code"
> & { usage?: WorkerUsage };

export const retryRoleKeys = {
  triager: "triagers",
  planner: "planners",
  "plan-checker": "planCheckers",
  builder: "builders",
  reviewer: "reviewers",
  "ci-healer": "ciHealers",
  shipper: "shippers",
} as const;

function compareComments(left: GitHubComment, right: GitHubComment): number {
  if (
    !Number.isFinite(Date.parse(left.createdAt)) ||
    !Number.isFinite(Date.parse(right.createdAt))
  ) {
    throw new OutcomeError(
      "MALFORMED",
      "Retry history has an invalid timestamp",
    );
  }
  return (
    Date.parse(left.createdAt) - Date.parse(right.createdAt) ||
    left.id - right.id
  );
}

export function retryLaneIssue(
  comments: readonly GitHubComment[],
  issue: number,
  config: PipelineConfig,
): number {
  const parents = new Set<number>();
  for (const comment of comments) {
    if (!config.github.humanApprovers.includes(comment.author)) continue;
    const child = decodeArtifact(comment.body, "epic-child");
    if (child === undefined) continue;
    if (child.actor !== comment.author || child.epic === issue) {
      throw new OutcomeError(
        "MALFORMED",
        "Retry lane child identity is invalid",
      );
    }
    parents.add(child.epic);
  }
  if (parents.size > 1) {
    throw new OutcomeError("CONFLICT", "Retry lane has multiple parent epics");
  }
  return [...parents][0] ?? issue;
}

function latestRetryReset(
  comments: readonly GitHubComment[],
  issue: number,
  config: PipelineConfig,
): GitHubComment | undefined {
  let reset: GitHubComment | undefined;
  for (const comment of comments) {
    if (!config.github.humanApprovers.includes(comment.author)) continue;
    const artifact = decodeArtifact(comment.body, "retry-reset");
    if (artifact === undefined) continue;
    if (artifact.actor !== comment.author || artifact.issue !== issue) {
      throw new OutcomeError("MALFORMED", "Retry reset identity is invalid");
    }
    if (reset === undefined || compareComments(comment, reset) > 0)
      reset = comment;
  }
  return reset;
}

function abandonedStage(stage: RetryStage, claims: ClaimState): boolean {
  const started = Date.parse(stage.createdAt);
  const candidates = [
    ...claims.live,
    ...claims.lapsed,
    ...claims.released.filter(
      (claim) => started <= Date.parse(claim.releasedAt),
    ),
  ].filter(
    (claim) =>
      (stage.role !== "builder" || claim.actor === stage.actor) &&
      Date.parse(claim.createdAt) <= started &&
      started < Date.parse(claim.expiresAt),
  );
  // V1 stages have no lane nonce. Only an unambiguous acquisition window
  // can tie an interrupted stage to a claim without changing the wire format.
  if (candidates.length !== 1) return false;
  const claim = candidates[0]!;
  return !claims.live.some((live) => live.laneNonce === claim.laneNonce);
}

export async function readRetryBudget(
  adapter: Pick<
    GitHubAdapter,
    "currentActor" | "listIssueComments" | "listPullRequests"
  >,
  issue: number,
  config: PipelineConfig,
  options: {
    comments?: readonly GitHubComment[];
    pullRequests?: readonly GitHubPullRequest[];
    now?: Date;
    environment?: Readonly<Record<string, string | undefined>>;
  } = {},
): Promise<Reading<RetryBudget>> {
  try {
    const environment = options.environment ?? process.env;
    let comments = options.comments ?? (await adapter.listIssueComments(issue));
    const root = retryLaneIssue(comments, issue, config);
    if (root !== issue) comments = await adapter.listIssueComments(root);
    const issues = new Set([root]);
    const reset = latestRetryReset(comments, root, config);
    for (const comment of comments) {
      if (!config.github.humanApprovers.includes(comment.author)) continue;
      const children = decodeArtifact(comment.body, "epic-children");
      if (children === undefined) continue;
      if (children.actor !== comment.author || children.epic !== root) {
        throw new OutcomeError(
          "MALFORMED",
          "Retry lane epic identity is invalid",
        );
      }
      for (const child of children.children) issues.add(child.issue);
    }
    const afterReset = (comment: GitHubComment) =>
      reset === undefined || compareComments(comment, reset) > 0;
    const stages = new Map<string, RetryStage>();
    let claims: ClaimState | undefined;
    for (const comment of comments) {
      if (
        !Object.values(config.roles).some((actors) =>
          actors.includes(comment.author),
        )
      )
        continue;
      if (!afterReset(comment)) continue;
      const stage = decodeArtifact(comment.body, "retry-stage");
      if (stage === undefined) continue;
      if (
        stage.actor !== comment.author ||
        stage.issue !== root ||
        !config.roles[retryRoleKeys[stage.role]].includes(stage.actor)
      ) {
        throw new OutcomeError("MALFORMED", "Retry stage identity is invalid");
      }
      if (stages.has(stage.stageId)) {
        throw new OutcomeError("CONFLICT", "Duplicate retry stage records");
      }
      if (
        stage.status === "running" &&
        !(
          stage.stageId === environment.AGENT_PIPELINE_WORKER_RUN_ID &&
          String(root) ===
            (environment.AGENT_PIPELINE_EPIC ??
              environment.AGENT_PIPELINE_ISSUE) &&
          stage.role === environment.AGENT_PIPELINE_ROLE &&
          stage.actor === (await adapter.currentActor())
        )
      ) {
        // Claim provenance is checked by canonical config digest, not base SHA.
        claims ??= resolveClaimState(
          comments,
          root,
          config,
          "",
          configDigest(config),
          options.now ?? new Date(),
        );
        if (!abandonedStage(stage, claims)) {
          throw new OutcomeError(
            "UNKNOWN",
            "A stage has no durable terminal outcome",
            {
              stageId: stage.stageId,
            },
          );
        }
        stages.set(stage.stageId, {
          ...stage,
          status: "machinery-failed",
        });
        continue;
      }
      stages.set(stage.stageId, stage);
    }
    const histories: Array<{
      number: number;
      comments: readonly GitHubComment[];
    }> = [{ number: root, comments }];
    for (const child of issues) {
      if (child !== root)
        histories.push({
          number: child,
          comments: await adapter.listIssueComments(child),
        });
    }
    const prs = options.pullRequests ?? (await adapter.listPullRequests("all"));
    const operatorLanes = histories.flatMap((history) => {
      const lane = operatorLaneForIssue(
        history.comments,
        history.number,
        config,
      );
      return lane === undefined ? [] : [lane];
    });
    for (const pr of prs) {
      const operatorLane = operatorLanes.find((lane) => lane.pr === pr.number);
      if (operatorLane !== undefined) {
        const prComments = await adapter.listIssueComments(pr.number);
        const identity = operatorLaneForPullRequest(prComments, pr, config);
        if (identity?.issue !== operatorLane.issue) {
          throw new OutcomeError(
            "MALFORMED",
            "Retry history operator identity is incomplete",
          );
        }
        histories.push({ number: pr.number, comments: prComments });
        continue;
      }
      if (!config.roles.builders.includes(pr.author)) continue;
      const build = decodeArtifact(pr.body, "build-record");
      if (build === undefined || !issues.has(build.issue)) continue;
      if (build.builder !== pr.author) {
        throw new OutcomeError(
          "MALFORMED",
          "Retry history build identity is invalid",
        );
      }
      histories.push({
        number: pr.number,
        comments: await adapter.listIssueComments(pr.number),
      });
    }
    const rejections = new Set<number>();
    for (const history of histories) {
      for (const comment of history.comments) {
        if (!config.roles.reviewers.includes(comment.author)) continue;
        if (!afterReset(comment)) continue;
        const verdict = decodeArtifact(
          comment.body,
          issues.has(history.number) ? "range-verdict" : "review-verdict",
        );
        if (verdict === undefined) continue;
        if (
          verdict.actor !== comment.author ||
          ("issue" in verdict && verdict.issue !== history.number)
        ) {
          throw new OutcomeError(
            "MALFORMED",
            "Retry history verdict identity is invalid",
          );
        }
        if (verdict.verdict === "request-changes") rejections.add(comment.id);
      }
    }
    return present({
      issue: root,
      repairRounds: {
        used: rejections.size,
        limit: config.retryBudgets.repairRounds,
      },
      machineryLaps: {
        used: [...stages.values()].filter(
          (stage) => stage.status === "machinery-failed",
        ).length,
        limit: config.retryBudgets.machineryLaps,
      },
    });
  } catch (error) {
    if (error instanceof OutcomeError && error.outcome.code === "RATE_LIMITED")
      throw error;
    const failure = failureFromUnknown(error);
    return unreadable(`${failure.code}: ${failure.message}`);
  }
}

export function retryBudgetStop(
  budget: Reading<RetryBudget>,
): string | undefined {
  if (budget.state !== "present") return "retry-budget-unreadable";
  if (budget.value.repairRounds.used >= budget.value.repairRounds.limit)
    return "repair-budget-spent";
  if (budget.value.machineryLaps.used >= budget.value.machineryLaps.limit)
    return "machinery-budget-spent";
  return undefined;
}

export async function recordRetryStage(
  adapter: Pick<
    GitHubAdapter,
    | "currentActor"
    | "listIssueComments"
    | "listPullRequests"
    | "postComment"
    | "updateComment"
  >,
  config: PipelineConfig,
  update: RetryStageUpdate,
  now: Date,
): Promise<void> {
  const actor = await adapter.currentActor();
  if (!config.roles[retryRoleKeys[update.role]].includes(actor)) {
    throw new OutcomeError(
      "UNAUTHORIZED",
      "Actor cannot record this retry stage",
    );
  }
  const comments = await adapter.listIssueComments(update.issue);
  if (retryLaneIssue(comments, update.issue, config) !== update.issue) {
    throw new OutcomeError(
      "INVALID_INPUT",
      "Retry stages belong to the epic lane, not its child",
    );
  }
  const reset = latestRetryReset(comments, update.issue, config);
  const existing = comments.filter((comment) => {
    if (
      comment.author !== actor ||
      (reset !== undefined && compareComments(comment, reset) <= 0)
    )
      return false;
    return (
      decodeArtifact(comment.body, "retry-stage")?.stageId === update.stageId
    );
  });
  if (existing.length > 1)
    throw new OutcomeError("CONFLICT", "Duplicate retry stage records");
  const previous = existing[0];
  const prior =
    previous === undefined
      ? undefined
      : decodeArtifact(previous.body, "retry-stage");
  const { usage, ...retryUpdate } = update;
  const stage = RetryStageSchema.parse({
    version: 1,
    kind: "retry-stage",
    ...retryUpdate,
    actor,
    createdAt: prior?.createdAt ?? now.toISOString(),
  });
  if (
    prior !== undefined &&
    (prior.issue !== stage.issue || prior.role !== stage.role)
  ) {
    throw new OutcomeError("CONFLICT", "Retry stage identity changed");
  }
  // Keep the strict v1 retry payload readable by CLIs without spend support.
  const body = [
    encodeArtifact("retry-stage", stage),
    ...(usage === undefined
      ? []
      : [
          encodeArtifact("stage-usage", {
            version: 1,
            kind: "stage-usage",
            issue: stage.issue,
            stageId: stage.stageId,
            actor: stage.actor,
            role: stage.role,
            createdAt: stage.createdAt,
            usage,
          }),
        ]),
  ].join("\n");
  if (previous?.body === body) return;
  if (prior !== undefined && prior.status !== "running") {
    throw new OutcomeError("CONFLICT", "A terminal retry stage is immutable");
  }
  if (update.status === "running") {
    const budget = await readRetryBudget(adapter, update.issue, config, {
      comments,
      now,
    });
    const stop = retryBudgetStop(budget);
    if (stop !== undefined)
      throw new OutcomeError("BLOCKED", stop, { retryBudget: budget });
  }
  if (previous === undefined) {
    await adapter.postComment(update.issue, body);
  } else {
    await adapter.updateComment(previous.id, body, actor, previous.body);
  }
}

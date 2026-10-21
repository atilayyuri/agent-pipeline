import { decodeArtifact } from "./artifacts.js";
import type { PipelineConfig } from "./config.js";
import type { GitHubAdapter, GitHubComment } from "./github.js";
import { failureFromUnknown, OutcomeError } from "./outcome.js";
import { present, unreadable, type Reading } from "./reading.js";
import { retryLaneIssue, retryRoleKeys } from "./retry-budget.js";

export interface LaneSpend {
  issue: number;
  knownAiCredits: number;
  capAiCredits: number;
  unknownStages: number;
  complete: boolean;
  budget: "under-budget" | "incomplete" | "warning" | "cap-reached";
}

export async function readLaneSpend(
  adapter: Pick<GitHubAdapter, "listIssueComments">,
  issue: number,
  config: PipelineConfig,
  cachedComments?: readonly GitHubComment[],
): Promise<Reading<LaneSpend>> {
  try {
    let comments = cachedComments ?? (await adapter.listIssueComments(issue));
    const root = retryLaneIssue(comments, issue, config);
    if (root !== issue) comments = await adapter.listIssueComments(root);
    let knownNanoAiu = 0n;
    let unknownStages = 0;
    const stages = new Set<string>();
    for (const comment of comments) {
      if (
        !Object.values(config.roles).some((actors) =>
          actors.includes(comment.author),
        )
      )
        continue;
      const stage = decodeArtifact(comment.body, "retry-stage");
      if (stage === undefined) continue;
      if (
        stage.actor !== comment.author ||
        stage.issue !== root ||
        !config.roles[retryRoleKeys[stage.role]].includes(stage.actor)
      ) {
        throw new OutcomeError("MALFORMED", "Spend stage identity is invalid");
      }
      if (stages.has(stage.stageId)) {
        throw new OutcomeError("CONFLICT", "Duplicate spend stage records");
      }
      stages.add(stage.stageId);
      const usage = decodeArtifact(comment.body, "stage-usage");
      if (
        usage !== undefined &&
        (usage.actor !== stage.actor ||
          usage.issue !== stage.issue ||
          usage.stageId !== stage.stageId ||
          usage.role !== stage.role ||
          usage.createdAt !== stage.createdAt)
      ) {
        throw new OutcomeError("MALFORMED", "Spend usage identity is invalid");
      }
      const credits = usage?.usage.aiCredits;
      if (credits?.state === "present")
        knownNanoAiu += BigInt(Math.round(credits.value * 1e9));
      else unknownStages += 1;
    }
    const knownAiCredits = Number(knownNanoAiu) / 1e9;
    if (!Number.isFinite(knownAiCredits)) {
      throw new OutcomeError(
        "MALFORMED",
        "Lane spend exceeds the supported numeric range",
      );
    }
    const capAiCredits = config.spendLimits.laneAiCredits;
    return present({
      issue: root,
      knownAiCredits,
      capAiCredits,
      unknownStages,
      complete: unknownStages === 0,
      budget:
        knownAiCredits >= capAiCredits
          ? "cap-reached"
          : knownAiCredits >= capAiCredits * 0.8
            ? "warning"
            : unknownStages > 0
              ? "incomplete"
              : "under-budget",
    });
  } catch (error) {
    if (error instanceof OutcomeError && error.outcome.code === "RATE_LIMITED")
      throw error;
    const failure = failureFromUnknown(error);
    return unreadable(`${failure.code}: ${failure.message}`);
  }
}

export function spendCapReached(spend: Reading<LaneSpend>): boolean {
  return spend.state === "present" && spend.value.budget === "cap-reached";
}

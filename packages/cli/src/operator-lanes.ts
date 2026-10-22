import { decodeArtifact, stableJson, type OperatorLane } from "./artifacts.js";
import type { PipelineConfig } from "./config.js";
import type {
  GitHubAdapter,
  GitHubComment,
  GitHubPullRequest,
} from "./github.js";
import { OutcomeError } from "./outcome.js";
import type { TrustedPolicy } from "./policy.js";

function bindings(
  comments: readonly GitHubComment[],
  config: PipelineConfig,
): OperatorLane[] {
  return comments
    .filter((comment) => config.github.humanApprovers.includes(comment.author))
    .toSorted(
      (left, right) =>
        left.createdAt.localeCompare(right.createdAt) || left.id - right.id,
    )
    .flatMap((comment) => {
      const lane = decodeArtifact(comment.body, "operator-lane");
      if (lane === undefined) return [];
      if (lane.actor !== comment.author) {
        throw new OutcomeError(
          "MALFORMED",
          "Operator lane actor differs from its authenticated comment author",
        );
      }
      return [lane];
    });
}

export function operatorLaneForIssue(
  comments: readonly GitHubComment[],
  issue: number,
  config: PipelineConfig,
): OperatorLane | undefined {
  const lanes = bindings(comments, config);
  if (
    lanes.some((lane) => lane.issue !== issue) ||
    new Set(lanes.map((lane) => `${lane.pr}:${lane.actor}`)).size > 1
  ) {
    throw new OutcomeError("CONFLICT", "Issue has conflicting operator lanes");
  }
  return lanes.at(-1);
}

export function operatorLaneForPullRequest(
  comments: readonly GitHubComment[],
  pr: GitHubPullRequest,
  config: PipelineConfig,
): OperatorLane | undefined {
  const lanes = bindings(comments, config);
  if (
    lanes.some((lane) => lane.pr !== pr.number || lane.actor !== pr.author) ||
    new Set(lanes.map((lane) => lane.issue)).size > 1
  ) {
    throw new OutcomeError(
      "CONFLICT",
      "Pull request has conflicting operator lanes",
    );
  }
  const lane = lanes.at(-1);
  if (
    lane !== undefined &&
    decodeArtifact(pr.body, "build-record") !== undefined
  ) {
    throw new OutcomeError(
      "CONFLICT",
      "An operator pull request cannot also carry a builder identity",
    );
  }
  return lane;
}

export async function readOperatorLane(
  adapter: GitHubAdapter,
  pr: GitHubPullRequest,
  config: PipelineConfig,
  comments?: readonly GitHubComment[],
): Promise<OperatorLane | undefined> {
  const lane = operatorLaneForPullRequest(
    comments ?? (await adapter.listIssueComments(pr.number)),
    pr,
    config,
  );
  if (lane === undefined) return undefined;
  const issueLane = operatorLaneForIssue(
    await adapter.listIssueComments(lane.issue),
    lane.issue,
    config,
  );
  if (stableJson(issueLane) !== stableJson(lane)) {
    throw new OutcomeError(
      "BLOCKED",
      "Operator lane publication is incomplete; the operator must bind again",
      { issue: lane.issue, pr: pr.number },
    );
  }
  return lane;
}

export function assertOperatorClosingIssue(
  body: string,
  issue: number,
  repository: string,
): void {
  // Accept standalone closing directives, not prose, code or ambiguous lists.
  let fence: string | undefined;
  const directives = body
    .replace(/<!--[\s\S]*?(?:-->|$)/g, "")
    .split(/\r?\n/)
    .filter((line) => {
      const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (marker !== null) {
        if (fence === undefined) fence = marker[1]!;
        else if (
          marker[1]![0] === fence[0] &&
          marker[1]!.length >= fence.length &&
          marker[2]!.trim() === ""
        )
          fence = undefined;
        return false;
      }
      return (
        fence === undefined &&
        /\b(?:close[sd]?|fix(?:es|ed)?|resolve[sd]?)\s+(?:#|https:\/\/github\.com\/|[\w.-]+\/[\w.-]+#)/i.test(
          line,
        )
      );
    });
  const local = `#${issue}`;
  const qualified = `${repository}#${issue}`.toLowerCase();
  const url = `https://github.com/${repository}/issues/${issue}`.toLowerCase();
  if (
    directives.length === 0 ||
    directives.some((line) => {
      const match =
        /^ {0,3}(?:[-*] )?(?:close[sd]?|fix(?:es|ed)?|resolve[sd]?)\s+(\S+?)\.?\s*$/i.exec(
          line,
        );
      const reference = match?.[1]?.toLowerCase();
      return ![local, qualified, url].includes(reference ?? "");
    })
  ) {
    throw new OutcomeError(
      "BLOCKED",
      "Operator pull request body must close exactly its bound issue using standalone closing directives outside code",
      { issue, repository },
    );
  }
}

export function assertOperatorLaneCurrent(
  lane: OperatorLane,
  pr: GitHubPullRequest,
  policy: TrustedPolicy,
): void {
  if (
    lane.sha !== pr.headSha ||
    lane.policySha !== policy.commitSha ||
    lane.configDigest !== policy.configDigest
  ) {
    throw new OutcomeError(
      "STALE",
      "Operator lane binding is stale; the operator must update and bind again",
      { issue: lane.issue, pr: pr.number, sha: pr.headSha },
    );
  }
  assertOperatorClosingIssue(pr.body, lane.issue, policy.repository);
}

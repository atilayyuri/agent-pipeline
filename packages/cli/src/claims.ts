import {
  ClaimRecordSchema,
  decodeArtifact,
  type ClaimRecord,
} from "./artifacts.js";
import type { PipelineConfig } from "./config.js";
import type { GitHubComment } from "./github.js";
import { OutcomeError } from "./outcome.js";

export interface Clock {
  now(): Date;
}

export const systemClock: Clock = {
  now: () => new Date(),
};

export interface LiveClaim {
  actor: string;
  laneNonce: string;
  tokenNonce: string;
  createdAt: string;
  expiresAt: string;
  commentId: number;
}

function timestamp(value: string, field: string): number {
  const milliseconds = Date.parse(value);
  if (!Number.isFinite(milliseconds)) {
    throw new OutcomeError(
      "MALFORMED",
      `Claim ${field} is not a valid timestamp`,
    );
  }
  return milliseconds;
}

export interface ClaimState {
  /** Claims whose window still covers `now`. Exactly one may hold a lane. */
  live: LiveClaim[];
  /**
   * Claims that were acquired, never released, and whose window has closed. A
   * lapsed claim is a PROVEN NEGATIVE and never the same answer as "no claim
   * was ever made": the first says a builder stopped reporting, the second says
   * the issue was never picked up, and they take opposite remedies. Folding
   * them together is how an abandoned lane looks identical to a fresh one.
   */
  lapsed: LiveClaim[];
}

export function resolveClaimState(
  comments: readonly GitHubComment[],
  issue: number,
  config: PipelineConfig,
  _policySha: string,
  policyDigest: string,
  now: Date,
): ClaimState {
  const trusted = new Set(config.roles.builders);
  const nowMs = now.getTime();
  const records: Array<{ comment: GitHubComment; record: ClaimRecord }> = [];
  for (const comment of comments) {
    if (!comment.body.includes("<!-- agent-pipeline:claim:v1\n")) continue;
    if (!trusted.has(comment.author)) continue;
    const record = decodeArtifact(comment.body, "claim");
    if (record === undefined) continue;
    const parsed = ClaimRecordSchema.parse(record);
    if (parsed.actor !== comment.author || parsed.issue !== issue) {
      throw new OutcomeError(
        "MALFORMED",
        "Trusted claim marker identity mismatch",
      );
    }
    // The acquisition retains its base-SHA provenance, but unrelated commits
    // must not erase a lease when the complete canonical policy is unchanged.
    if (parsed.configDigest !== policyDigest) {
      continue;
    }
    const created = timestamp(parsed.createdAt, "createdAt");
    const expires = timestamp(parsed.expiresAt, "expiresAt");
    const githubCreated = timestamp(comment.createdAt, "GitHub createdAt");
    const skewMs = config.issuePolicy.maxClockSkewSeconds * 1_000;
    if (Math.abs(created - githubCreated) > skewMs) {
      throw new OutcomeError(
        "MALFORMED",
        "Trusted claim marker timestamp does not match GitHub",
      );
    }
    if (githubCreated > nowMs + skewMs) {
      throw new OutcomeError(
        "MALFORMED",
        "Trusted claim marker is too far in the future",
      );
    }
    const ttlMs = config.issuePolicy.claimTtlSeconds * 1_000;
    if (expires <= created || expires - created > ttlMs) {
      throw new OutcomeError(
        "MALFORMED",
        "Trusted claim marker TTL is invalid",
      );
    }
    records.push({ comment, record: parsed });
  }
  records.sort(
    (left, right) =>
      timestamp(left.comment.createdAt, "GitHub createdAt") -
        timestamp(right.comment.createdAt, "GitHub createdAt") ||
      left.comment.id - right.comment.id,
  );
  const active = new Map<string, LiveClaim>();
  for (const { comment, record } of records) {
    if (record.action === "acquire") {
      const existing = active.get(record.tokenNonce);
      if (
        existing !== undefined &&
        (existing.actor !== record.actor ||
          existing.laneNonce !== record.laneNonce)
      ) {
        throw new OutcomeError(
          "MALFORMED",
          "Trusted actors reused a claim token across lanes",
        );
      }
      active.set(record.tokenNonce, {
        actor: record.actor,
        laneNonce: record.laneNonce,
        tokenNonce: record.tokenNonce,
        createdAt: existing?.createdAt ?? comment.createdAt,
        expiresAt: record.expiresAt,
        commentId: existing?.commentId ?? comment.id,
      });
    } else {
      const existing = active.get(record.tokenNonce);
      if (
        existing !== undefined &&
        (existing.actor !== record.actor ||
          existing.laneNonce !== record.laneNonce)
      ) {
        throw new OutcomeError(
          "MALFORMED",
          "Trusted actor attempted to release another lane token",
        );
      }
      active.delete(record.tokenNonce);
    }
  }
  const byAge = (left: LiveClaim, right: LiveClaim): number =>
    timestamp(left.createdAt, "createdAt") -
      timestamp(right.createdAt, "createdAt") ||
    left.commentId - right.commentId;
  const outstanding = [...active.values()];
  return {
    live: outstanding
      .filter((claim) => timestamp(claim.expiresAt, "expiresAt") > nowMs)
      .sort(byAge),
    lapsed: outstanding
      .filter((claim) => timestamp(claim.expiresAt, "expiresAt") <= nowMs)
      .sort(byAge),
  };
}

export function resolveLiveClaims(
  comments: readonly GitHubComment[],
  issue: number,
  config: PipelineConfig,
  policySha: string,
  policyDigest: string,
  now: Date,
): LiveClaim[] {
  return resolveClaimState(
    comments,
    issue,
    config,
    policySha,
    policyDigest,
    now,
  ).live;
}

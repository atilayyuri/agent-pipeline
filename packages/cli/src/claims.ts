import {
  ClaimRecordSchema,
  decodeArtifact,
  encodeArtifact,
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

export function claimComment(record: ClaimRecord): string {
  const summary =
    record.action === "renew"
      ? `Claim heartbeat: ${record.actor}, lane \`${record.laneNonce}\`. Renewed ${record.renewalCount} time(s); latest ${record.renewedAt}; expires ${record.expiresAt}.`
      : `Claim ${record.action === "acquire" ? "acquired" : "released"}: ${record.actor}, lane \`${record.laneNonce}\`, at ${record.createdAt}.`;
  return `${summary}\n\n${encodeArtifact("claim", record)}`;
}

export interface LiveClaim {
  actor: string;
  laneNonce: string;
  tokenNonce: string;
  createdAt: string;
  expiresAt: string;
  commentId: number;
  renewalCommentId?: number;
  renewalCount?: number;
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
  released: Array<LiveClaim & { releasedAt: string; releaseCommentId: number }>;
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
    let windowStart = created;
    if (parsed.action === "renew") {
      windowStart = timestamp(parsed.renewedAt, "renewedAt");
      const previousExpires = timestamp(
        parsed.previousExpiresAt,
        "previousExpiresAt",
      );
      if (comment.updatedAt === undefined) {
        throw new OutcomeError(
          "MALFORMED",
          "Claim heartbeat lacks GitHub updatedAt",
        );
      }
      const githubUpdated = timestamp(comment.updatedAt, "GitHub updatedAt");
      if (
        windowStart < created ||
        windowStart >= previousExpires ||
        expires <= previousExpires ||
        githubUpdated < githubCreated ||
        githubUpdated >= previousExpires ||
        githubUpdated > nowMs + skewMs ||
        Math.abs(windowStart - githubUpdated) > skewMs
      ) {
        throw new OutcomeError(
          "MALFORMED",
          "Trusted claim heartbeat window or timestamp is invalid",
        );
      }
    }
    if (expires <= windowStart || expires - windowStart > ttlMs) {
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
  const acquisitions = new Map<string, LiveClaim>();
  const heartbeats = new Map<string, number>();
  const releases = new Map<
    string,
    { comment: GitHubComment; record: ClaimRecord }
  >();
  for (const { comment, record } of records) {
    const existing = acquisitions.get(record.tokenNonce);
    if (
      existing !== undefined &&
      (existing.actor !== record.actor ||
        existing.laneNonce !== record.laneNonce)
    ) {
      throw new OutcomeError(
        "MALFORMED",
        record.action === "release"
          ? "Trusted actor attempted to release another lane token"
          : "Trusted actors reused a claim token across lanes",
      );
    }
    if (record.action === "acquire") {
      acquisitions.set(record.tokenNonce, {
        actor: record.actor,
        laneNonce: record.laneNonce,
        tokenNonce: record.tokenNonce,
        createdAt: existing?.createdAt ?? comment.createdAt,
        expiresAt: record.expiresAt,
        commentId: existing?.commentId ?? comment.id,
      });
    } else if (record.action === "renew") {
      if (
        existing === undefined ||
        existing.commentId !== record.acquisitionCommentId
      ) {
        throw new OutcomeError(
          "MALFORMED",
          "Claim heartbeat lacks its original acquisition",
        );
      }
      if (
        timestamp(comment.createdAt, "GitHub createdAt") >=
          timestamp(existing.expiresAt, "expiresAt") ||
        (record.renewalCount === 1 &&
          (timestamp(record.renewedAt, "renewedAt") !==
            timestamp(record.createdAt, "createdAt") ||
            record.previousExpiresAt !== existing.expiresAt))
      ) {
        throw new OutcomeError(
          "MALFORMED",
          "Claim heartbeat does not continue its acquisition window",
        );
      }
      if (heartbeats.has(record.tokenNonce)) {
        throw new OutcomeError(
          "CONFLICT",
          "Multiple heartbeat comments exist for one claim token",
        );
      }
      heartbeats.set(record.tokenNonce, comment.id);
    } else {
      releases.set(record.tokenNonce, { comment, record });
    }
  }
  // Heartbeat edits must not change acquisition priority or undo an immutable
  // release, including when an in-flight renewal finishes after the release.
  const active = new Map(acquisitions);
  for (const { comment, record } of records) {
    if (record.action !== "renew") continue;
    const acquisition = acquisitions.get(record.tokenNonce)!;
    if (
      timestamp(record.previousExpiresAt, "previousExpiresAt") <
      timestamp(acquisition.expiresAt, "expiresAt")
    ) {
      throw new OutcomeError(
        "MALFORMED",
        "Claim heartbeat precedes a later acquisition window",
      );
    }
    active.set(record.tokenNonce, {
      ...acquisition,
      expiresAt: record.expiresAt,
      renewalCommentId: comment.id,
      renewalCount: record.renewalCount,
    });
  }
  const released: ClaimState["released"] = [];
  for (const [token, { comment, record }] of releases) {
    const claim = active.get(token);
    if (claim !== undefined) {
      if (
        claim.actor !== record.actor ||
        claim.laneNonce !== record.laneNonce
      ) {
        throw new OutcomeError(
          "MALFORMED",
          "Trusted actor attempted to release another lane token",
        );
      }
      released.push({
        ...claim,
        releasedAt: record.createdAt,
        releaseCommentId: comment.id,
      });
      active.delete(token);
    }
  }
  const byAge = (left: LiveClaim, right: LiveClaim): number =>
    timestamp(left.createdAt, "createdAt") -
      timestamp(right.createdAt, "createdAt") ||
    left.commentId - right.commentId;
  const outstanding = [...active.values()];
  return {
    released: released.sort(byAge),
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

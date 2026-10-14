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
  /**
   * The heartbeat snapshot was stored outside the window it claims to
   * continue, so the claim keeps only its acquisition window.
   */
  heartbeatOutsideWindow?: true;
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
  const records: Array<{
    comment: GitHubComment;
    record: ClaimRecord;
    outsideWindow: boolean;
  }> = [];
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
    const createdOutsideSkew = Math.abs(created - githubCreated) > skewMs;
    if (createdOutsideSkew && parsed.action !== "renew") {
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
    let outsideWindow = false;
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
        expires <= previousExpires ||
        githubUpdated < githubCreated ||
        githubUpdated > nowMs + skewMs
      ) {
        throw new OutcomeError(
          "MALFORMED",
          "Trusted claim heartbeat window or timestamp is invalid",
        );
      }
      // Latency and clock skew can land a genuine renewal outside its window.
      // Such a snapshot must not extend the claim, but it must not make the
      // whole issue unreadable either, or no lane could recover or take over.
      outsideWindow =
        createdOutsideSkew ||
        windowStart < created ||
        windowStart >= previousExpires ||
        githubUpdated >= previousExpires ||
        Math.abs(windowStart - githubUpdated) > skewMs;
    }
    if (expires <= windowStart || expires - windowStart > ttlMs) {
      throw new OutcomeError(
        "MALFORMED",
        "Trusted claim marker TTL is invalid",
      );
    }
    records.push({ comment, record: parsed, outsideWindow });
  }
  // Simultaneous first renewals can each post a heartbeat. The lowest comment
  // ID is the token's only heartbeat; later duplicates never extend the claim.
  const heartbeatIds = new Map<string, number>();
  for (const { comment, record } of records) {
    if (record.action !== "renew") continue;
    const current = heartbeatIds.get(record.tokenNonce);
    if (current === undefined || comment.id < current) {
      heartbeatIds.set(record.tokenNonce, comment.id);
    }
  }
  records.sort(
    (left, right) =>
      timestamp(left.comment.createdAt, "GitHub createdAt") -
        timestamp(right.comment.createdAt, "GitHub createdAt") ||
      left.comment.id - right.comment.id,
  );
  const acquisitions = new Map<string, LiveClaim>();
  const lateHeartbeats = new Set<number>();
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
      if (heartbeatIds.get(record.tokenNonce) !== comment.id) continue;
      if (
        record.renewalCount === 1 &&
        (timestamp(record.renewedAt, "renewedAt") !==
          timestamp(record.createdAt, "createdAt") ||
          record.previousExpiresAt !== existing.expiresAt)
      ) {
        throw new OutcomeError(
          "MALFORMED",
          "Claim heartbeat does not continue its acquisition window",
        );
      }
      if (
        timestamp(comment.createdAt, "GitHub createdAt") >=
        timestamp(existing.expiresAt, "expiresAt")
      ) {
        lateHeartbeats.add(comment.id);
      }
    } else {
      releases.set(record.tokenNonce, { comment, record });
    }
  }
  // Heartbeat edits must not change acquisition priority or undo an immutable
  // release, including when an in-flight renewal finishes after the release.
  const active = new Map(acquisitions);
  for (const { comment, record, outsideWindow } of records) {
    if (
      record.action !== "renew" ||
      heartbeatIds.get(record.tokenNonce) !== comment.id
    ) {
      continue;
    }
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
    const extending = !outsideWindow && !lateHeartbeats.has(comment.id);
    active.set(record.tokenNonce, {
      ...acquisition,
      expiresAt: extending ? record.expiresAt : acquisition.expiresAt,
      renewalCommentId: comment.id,
      renewalCount: record.renewalCount,
      ...(extending ? {} : { heartbeatOutsideWindow: true as const }),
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

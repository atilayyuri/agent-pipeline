import { matchesAny } from "./pattern.js";

export const tiers = ["trivial", "full"] as const;

export type Tier = (typeof tiers)[number];

export interface TierInput {
  /** Off unless a repository opts in. A gate is never lightened silently. */
  enabled: boolean;
  /** The single namespace a trivial diff is judged under. */
  namespace: string | undefined;
  /** Namespaces the diff actually touches, as `review scope` derived them. */
  applicable: readonly string[];
  files: readonly string[];
  /** `undefined` means the count could not be read, which forces the full tier. */
  changedLines: number | undefined;
  maxFiles: number;
  maxLines: number;
  controlPlane: boolean;
  highRisk: boolean;
  neverTrivial: readonly string[];
}

export interface TierDecision {
  tier: Tier;
  /**
   * Why the answer is what it is. On `full` these are the disqualifiers, and
   * there may be several: naming only the first would hide that a diff is
   * oversized AND touches the control plane.
   */
  reasons: string[];
  namespace?: string;
}

/**
 * Routes a diff to a review tier.
 *
 * **Default-deny.** The function starts at `full` and only reaches `trivial`
 * when every condition passes. Anything unread, unconfigured or out of bounds
 * stays `full`, so a failure to classify costs a bigger review rather than a
 * smaller one. The lighter tier is a REDUCED review, never a skipped one: a
 * trivial diff still needs a real verdict from a real reviewer, on one
 * namespace instead of several.
 */
export function classifyTier(input: TierInput): TierDecision {
  const reasons: string[] = [];

  if (!input.enabled) {
    return {
      tier: "full",
      reasons: ["the trivial tier is not enabled for this repository"],
    };
  }
  if (input.namespace === undefined || input.namespace === "") {
    // Declaring the tier without naming its namespace is a half-configuration,
    // and guessing which namespace to use would be the pipeline choosing its
    // own review bar.
    return {
      tier: "full",
      reasons: ["trivialTier.namespace is not declared"],
    };
  }
  if (!input.applicable.includes(input.namespace)) {
    reasons.push(
      `the diff does not touch the trivial namespace ${input.namespace}`,
    );
  }
  if (input.controlPlane) {
    reasons.push("the diff touches a control-plane path");
  }
  if (input.highRisk) {
    reasons.push("the diff touches a high-risk path");
  }
  const blocked = input.files.filter((file) =>
    matchesAny(input.neverTrivial, file),
  );
  if (blocked.length > 0) {
    reasons.push(`never-trivial paths changed: ${blocked.join(", ")}`);
  }
  if (input.files.length > input.maxFiles) {
    reasons.push(
      `${input.files.length} files changed, over the limit of ${input.maxFiles}`,
    );
  }
  if (input.changedLines === undefined) {
    reasons.push("the changed-line count could not be read");
  } else if (input.changedLines > input.maxLines) {
    reasons.push(
      `${input.changedLines} lines changed, over the limit of ${input.maxLines}`,
    );
  }

  if (reasons.length > 0) return { tier: "full", reasons };
  return {
    tier: "trivial",
    namespace: input.namespace,
    reasons: [
      `${input.files.length} file(s) and ${input.changedLines ?? 0} line(s), no control-plane, high-risk or never-trivial path`,
    ],
  };
}

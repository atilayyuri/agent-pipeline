import { OutcomeError } from "./outcome.js";
import {
  absent,
  describe,
  present,
  unreadable,
  type Reading,
} from "./reading.js";

export interface BranchProtection {
  requiresReview: boolean;
  requiredApprovals: number;
  requiresCodeOwnerReview: boolean;
  requiredChecks: string[];
  enforcesAdmins: boolean;
}

export interface RulesetSummary {
  count: number;
  requiredChecks: string[];
  mergeQueue: boolean;
}

export interface EnforcementReport {
  repository: string;
  defaultBranch: string;
  branchProtection: Reading<BranchProtection>;
  rulesets: Reading<RulesetSummary>;
  codeownersFile: Reading<{ path: string }>;
  /** Whether a code owner's approval is actually required, not merely listed. */
  codeownersEnforced: Reading<boolean>;
  mergeQueue: Reading<boolean>;
  summary: string;
}

/**
 * A 403 that says the plan does not offer a feature is a PROVEN ABSENCE, not a
 * failure to look: GitHub has told us the feature is not there. A 403 that says
 * the caller lacks rights is a failure to look, and reporting it as absence
 * would claim a gate is missing when it may be in force.
 *
 * Both are 403. The message is the only thing that separates them, which is why
 * this classification is its own tested function rather than an inline check.
 */
const PLAN_LIMITED =
  /upgrade to github|not available (?:for|on) (?:this|your)|requires? (?:github )?(?:pro|team|enterprise)|make this repository public/i;

const NEEDS_ADMIN = /admin rights|must have admin|resource not accessible/i;

export function classifyProbe<T>(
  error: unknown,
  subject: string,
  absentOn404: string,
): Reading<T> {
  if (!(error instanceof OutcomeError)) {
    const detail = error instanceof Error ? error.message : String(error);
    return unreadable(`${subject} could not be read: ${detail}`);
  }
  const { code, message } = error.outcome;
  const data = error.outcome.data as { detail?: unknown } | undefined;
  const detail = typeof data?.detail === "string" ? data.detail : message;

  if (code === "NOT_FOUND") return absent(absentOn404);
  if (code === "UNAUTHORIZED") {
    if (PLAN_LIMITED.test(detail)) {
      return absent(
        `this repository's plan does not offer ${subject} (GitHub: 403)`,
      );
    }
    if (NEEDS_ADMIN.test(detail)) {
      return unreadable(
        `the active token lacks the rights to read ${subject} (GitHub: 403)`,
      );
    }
    return unreadable(
      `${subject} returned 403 and the reason is not classified`,
    );
  }
  return unreadable(`${subject} read failed with ${code}`);
}

interface RawProtection {
  required_status_checks?: { contexts?: unknown } | null;
  required_pull_request_reviews?: {
    required_approving_review_count?: unknown;
    require_code_owner_reviews?: unknown;
  } | null;
  enforce_admins?: { enabled?: unknown } | null;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string")
    : [];
}

export function readProtection(raw: unknown): Reading<BranchProtection> {
  if (raw === null || typeof raw !== "object") {
    return unreadable("branch protection returned a shape we do not recognise");
  }
  const value = raw as RawProtection;
  const reviews = value.required_pull_request_reviews ?? null;
  return present({
    requiresReview: reviews !== null,
    requiredApprovals:
      typeof reviews?.required_approving_review_count === "number"
        ? reviews.required_approving_review_count
        : 0,
    requiresCodeOwnerReview: reviews?.require_code_owner_reviews === true,
    requiredChecks: stringList(value.required_status_checks?.contexts),
    enforcesAdmins: value.enforce_admins?.enabled === true,
  });
}

interface RawRuleset {
  rules?: unknown;
}

export function readRulesets(raw: unknown): Reading<RulesetSummary> {
  if (!Array.isArray(raw)) {
    return unreadable("rulesets returned a shape we do not recognise");
  }
  if (raw.length === 0) {
    return absent("no ruleset is configured");
  }
  const checks = new Set<string>();
  let mergeQueue = false;
  for (const entry of raw) {
    const rules = (entry as RawRuleset).rules;
    if (!Array.isArray(rules)) continue;
    for (const rule of rules) {
      const typed = rule as { type?: unknown; parameters?: unknown };
      if (typed.type === "merge_queue") mergeQueue = true;
      if (typed.type === "required_status_checks") {
        const parameters = typed.parameters as
          { required_status_checks?: unknown } | undefined;
        for (const check of Array.isArray(parameters?.required_status_checks)
          ? parameters.required_status_checks
          : []) {
          const context = (check as { context?: unknown }).context;
          if (typeof context === "string") checks.add(context);
        }
      }
    }
  }
  return present({
    count: raw.length,
    requiredChecks: [...checks].sort(),
    mergeQueue,
  });
}

/**
 * Composes the two independent sources. A required check can come from classic
 * branch protection or from a ruleset, and either being unreadable makes the
 * combined answer unreadable rather than empty.
 */
export function summariseEnforcement(
  report: Omit<EnforcementReport, "summary">,
): string {
  const parts = [
    `protection: ${describe(report.branchProtection, (value) =>
      value.requiresReview
        ? `on, ${value.requiredApprovals} approval(s)`
        : "on, no review required",
    )}`,
    `required checks: ${describe(report.rulesets, (value) =>
      value.requiredChecks.length === 0
        ? "none in rulesets"
        : `${value.requiredChecks.length} via rulesets`,
    )}`,
    `merge queue: ${describe(report.mergeQueue, (value) => (value ? "available" : "not configured"))}`,
    `CODEOWNERS: ${describe(report.codeownersEnforced, (value) => (value ? "enforced" : "present, not enforced"))}`,
  ];
  return parts.join(" · ");
}

import { z } from "zod";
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
  requiresUpToDateBranch: boolean;
  enforcesAdmins: boolean;
}

export interface BranchRules {
  requiredChecks: string[];
  requiresUpToDateBranch: boolean;
  mergeQueue: boolean;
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
  upToDateBranch: Reading<boolean>;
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
  required_status_checks?: { contexts?: unknown; strict?: unknown } | null;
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
  if (
    value.required_status_checks != null &&
    (typeof value.required_status_checks.strict !== "boolean" ||
      !Array.isArray(value.required_status_checks.contexts) ||
      !value.required_status_checks.contexts.every(
        (context: unknown) => typeof context === "string" && context.length > 0,
      ))
  ) {
    return unreadable(
      "branch protection did not report a strict status-check requirement",
    );
  }
  return present({
    requiresReview: reviews !== null,
    requiredApprovals:
      typeof reviews?.required_approving_review_count === "number"
        ? reviews.required_approving_review_count
        : 0,
    requiresCodeOwnerReview: reviews?.require_code_owner_reviews === true,
    requiredChecks: stringList(value.required_status_checks?.contexts),
    requiresUpToDateBranch:
      value.required_status_checks?.strict === true &&
      stringList(value.required_status_checks.contexts).length > 0,
    enforcesAdmins: value.enforce_admins?.enabled === true,
  });
}

export function readBranchRules(raw: unknown): Reading<BranchRules> {
  const parsed = z
    .array(
      z.object({
        type: z.string().min(1),
        parameters: z.unknown().optional(),
      }),
    )
    .safeParse(raw);
  if (!parsed.success) {
    return unreadable(
      "effective branch rules returned a shape we do not recognise",
    );
  }
  if (parsed.data.length === 0)
    return absent("no active rules apply to this branch");
  const checks = new Set<string>();
  let mergeQueue = false;
  let requiresUpToDateBranch = false;
  for (const entry of parsed.data) {
    if (entry.type === "merge_queue") mergeQueue = true;
    if (entry.type !== "required_status_checks") continue;
    const parameters = z
      .object({
        strict_required_status_checks_policy: z.boolean(),
        required_status_checks: z.array(
          z.object({ context: z.string().min(1) }),
        ),
      })
      .safeParse(entry.parameters);
    if (!parameters.success) {
      return unreadable(
        "effective branch rules contain malformed required status checks",
      );
    }
    for (const check of parameters.data.required_status_checks)
      checks.add(check.context);
    requiresUpToDateBranch ||=
      parameters.data.strict_required_status_checks_policy &&
      parameters.data.required_status_checks.length > 0;
  }
  return present({
    requiredChecks: [...checks].sort(),
    requiresUpToDateBranch,
    mergeQueue,
  });
}

export function upToDateRequirement(
  protection: Reading<BranchProtection>,
  rules: Reading<BranchRules>,
): Reading<boolean> {
  if (
    (protection.state === "present" &&
      protection.value.requiresUpToDateBranch) ||
    (rules.state === "present" && rules.value.requiresUpToDateBranch)
  )
    return present(true);
  if (protection.state === "unreadable") return unreadable(protection.reason);
  if (rules.state === "unreadable") return unreadable(rules.reason);
  return absent(
    "no strict required status checks require an up-to-date branch",
  );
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
    `up-to-date branch: ${describe(report.upToDateBranch, () => "required")}`,
    `CODEOWNERS: ${describe(report.codeownersEnforced, (value) => (value ? "enforced" : "present, not enforced"))}`,
  ];
  return parts.join(" · ");
}

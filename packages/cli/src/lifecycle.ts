import { OutcomeError } from "./outcome.js";

export const lifecycleStates = [
  "needs-triage",
  "ready-for-human",
  "ready-for-agent",
  "claimed",
  "planned",
  "building",
  "review",
  "repair",
  "ci-healing",
  "ready-to-ship",
  "merge-queued",
  "merged",
  "parked",
] as const;

export type LifecycleState = (typeof lifecycleStates)[number];

export const aliasableLifecycleStates = [
  "needs-triage",
  "ready-for-human",
  "ready-for-agent",
  "planned",
  "parked",
] as const satisfies readonly LifecycleState[];

export type StatusAliases = Readonly<Record<string, LifecycleState>>;

export function stateFromLabelSuffix(
  suffix: string,
  aliases: StatusAliases = {},
): LifecycleState | undefined {
  const canonical = lifecycleStates.find((state) => state === suffix);
  return (
    canonical ?? (Object.hasOwn(aliases, suffix) ? aliases[suffix] : undefined)
  );
}

export function statusLabel(
  state: LifecycleState,
  aliases: StatusAliases = {},
): string {
  const alias = Object.entries(aliases).find(([, target]) => target === state);
  return `status:${alias?.[0] ?? state}`;
}

export const triageApplySources = ["needs-triage"] as const;
export const triageApplyTargets = [
  "ready-for-agent",
  "ready-for-human",
  "parked",
] as const;
export const triageApproveSources = [
  "ready-for-human",
  "parked",
  "claimed",
  "planned",
  "building",
  "review",
  "repair",
  "ci-healing",
  "ready-to-ship",
] as const;
export const triageApproveTargets = ["ready-for-agent", "parked"] as const;

const transitions: Readonly<Record<LifecycleState, readonly LifecycleState[]>> =
  {
    "needs-triage": ["ready-for-human", "ready-for-agent", "parked"],
    "ready-for-human": ["ready-for-agent", "parked"],
    "ready-for-agent": ["claimed", "parked"],
    claimed: ["planned", "building", "ready-for-agent", "parked"],
    planned: ["building", "parked"],
    building: ["review", "parked"],
    review: ["repair", "ci-healing", "ready-to-ship", "parked"],
    repair: ["building", "review", "parked"],
    "ci-healing": ["review", "building", "parked"],
    "ready-to-ship": ["review", "merge-queued", "merged", "parked"],
    "merge-queued": ["merged", "parked"],
    merged: [],
    parked: ["ready-for-human", "ready-for-agent"],
  };

export function allowedTransitions(
  state: LifecycleState,
): readonly LifecycleState[] {
  return transitions[state];
}

export function assertTransition(
  from: LifecycleState,
  to: LifecycleState,
): void {
  if (!transitions[from].includes(to)) {
    throw new OutcomeError(
      "BLOCKED",
      `Lifecycle transition is not allowed: ${from} -> ${to}`,
      {
        from,
        to,
        allowed: transitions[from],
      },
    );
  }
}

export function stateFromLabels(
  labels: readonly string[],
  aliases: StatusAliases = {},
): LifecycleState {
  const raw = labels
    .filter((label) => label.startsWith("status:"))
    .map((label) => label.slice("status:".length));
  if (raw.length === 0) return "needs-triage";
  const states = raw
    .map((suffix) => stateFromLabelSuffix(suffix, aliases))
    .filter((state) => state !== undefined);
  if (states.length !== 1 || raw.length !== 1) {
    throw new OutcomeError(
      "MALFORMED",
      "Expected exactly one valid status label",
      { labels, states },
    );
  }
  return states[0]!;
}

/**
 * Which actor a lane in this state is waiting on.
 *
 * This map lives in code because routing is a decision, and a decision an agent
 * makes from a state name is a routing table it invented. `operate next-state`
 * relays this; nothing else derives it.
 */
export type LaneRoute =
  { kind: "role"; role: LifecycleRole } | { kind: "stop"; reason: string };

export type LifecycleRole =
  | "triager"
  | "planner"
  | "plan-checker"
  | "builder"
  | "reviewer"
  | "ci-healer"
  | "shipper";

export interface OperationTarget {
  kind: "issue" | "pull-request";
  number: number;
  issue?: number;
  sha?: string;
  /** A separate reviewer context for this required namespace. */
  namespace?: string;
  /** The epic whose lane this stage runs in. */
  epic?: number;
  /** The epic child this stage builds or reviews. */
  child?: number;
  /** Where the child's range must start on the epic branch. */
  childBase?: string;
  /** The epic lane branch. */
  branch?: string;
  /** The child's commit range a reviewer judges. */
  range?: {
    issue: number;
    branch: string;
    baseSha: string;
    headSha: string;
    contentDigest: string;
  };
}

export interface NextOperation {
  target: OperationTarget;
  next: LifecycleRole | null;
  stop: string | null;
}

const routes: Readonly<Record<LifecycleState, LaneRoute>> = {
  "needs-triage": { kind: "role", role: "triager" },
  "ready-for-human": {
    kind: "stop",
    reason: "waiting on a human product or architecture decision",
  },
  "ready-for-agent": { kind: "role", role: "builder" },
  claimed: { kind: "role", role: "builder" },
  planned: { kind: "role", role: "builder" },
  building: { kind: "role", role: "builder" },
  review: { kind: "role", role: "reviewer" },
  repair: { kind: "role", role: "builder" },
  "ci-healing": { kind: "role", role: "ci-healer" },
  "ready-to-ship": { kind: "role", role: "shipper" },
  "merge-queued": {
    kind: "stop",
    reason: "in the merge queue, which lands it on its own clock",
  },
  merged: { kind: "stop", reason: "already merged" },
  parked: { kind: "stop", reason: "parked for a human" },
};

export function routeState(state: LifecycleState): LaneRoute {
  return routes[state];
}

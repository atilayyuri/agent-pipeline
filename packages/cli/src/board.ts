import {
  stateFromLabelSuffix,
  type LifecycleState,
  type StatusAliases,
} from "./lifecycle.js";
import type { Reading } from "./reading.js";
import type { LaneSpend } from "./spend.js";

/**
 * How a lane is read off its labels. Classification is TOLERANT by design: the
 * board reports over a population, so one defective issue must not cost the
 * whole readout. Per-item failure is carried in the item.
 */
export type LaneClassification =
  | { kind: "state"; state: LifecycleState }
  | { kind: "unmanaged" }
  | { kind: "malformed"; reason: string };

/**
 * Where a lane sits for the operator's purposes. The point of the grouping is
 * that only ONE of these buckets is the operator's to act on.
 */
export const lanePhases = [
  "needs-operator",
  "in-flight",
  "available",
  "done",
  "outside",
  "defective",
] as const;

export type LanePhase = (typeof lanePhases)[number];

/** States that are the operator's own to clear. Nothing else is. */
const OPERATOR_STATES: readonly LifecycleState[] = [
  "ready-for-human",
  "parked",
];

const IN_FLIGHT_STATES: readonly LifecycleState[] = [
  "claimed",
  "planned",
  "building",
  "review",
  "repair",
  "ci-healing",
  "ready-to-ship",
  "merge-queued",
];

const AVAILABLE_STATES: readonly LifecycleState[] = [
  "needs-triage",
  "ready-for-agent",
];

const STATUS_PREFIX = "status:";

export function classifyLane(
  labels: readonly string[],
  aliases: StatusAliases = {},
): LaneClassification {
  const states = labels
    .filter((label) => label.startsWith(STATUS_PREFIX))
    .map((label) => label.slice(STATUS_PREFIX.length));
  const known = states
    .map((suffix) => stateFromLabelSuffix(suffix, aliases))
    .filter((state) => state !== undefined);
  if (states.length === 0) {
    // No status label at all: this issue is simply not in the pipeline. That is
    // a fact about the issue, not a failure to read it.
    return { kind: "unmanaged" };
  }
  if (states.length > 1) {
    return {
      kind: "malformed",
      reason: `several status labels: ${states.join(", ")}`,
    };
  }
  if (known.length !== 1) {
    return {
      kind: "malformed",
      reason: `unrecognised status label: ${states[0]!}`,
    };
  }
  return { kind: "state", state: known[0]! };
}

export function phaseOf(classification: LaneClassification): LanePhase {
  if (classification.kind === "unmanaged") return "outside";
  if (classification.kind === "malformed") return "defective";
  const { state } = classification;
  if (OPERATOR_STATES.includes(state)) return "needs-operator";
  if (IN_FLIGHT_STATES.includes(state)) return "in-flight";
  if (AVAILABLE_STATES.includes(state)) return "available";
  return "done";
}

/** True where a claim could legitimately stand, which bounds the deeper read. */
export function claimBearing(classification: LaneClassification): boolean {
  if (classification.kind !== "state") return false;
  return (
    IN_FLIGHT_STATES.includes(classification.state) ||
    AVAILABLE_STATES.includes(classification.state)
  );
}

export interface BoardLane {
  number: number;
  title: string;
  kind: "issue" | "pull-request";
  state: string;
  phase: LanePhase;
  url?: string;
  defect?: string;
  /**
   * Present only when the deeper claim read ran. `undefined` means NOT READ,
   * which is a different answer from `false`, and conflating them is how an
   * abandoned lane hides behind a shallow readout.
   */
  claim?: "live" | "abandoned" | "none";
  claimant?: string;
  spend?: Reading<LaneSpend>;
}

export interface BoardProject {
  repository: string;
  initiative?: string;
  lanes: BoardLane[];
  counts: Record<LanePhase, number>;
}

export interface BoardUnreachable {
  repository: string;
  initiative?: string;
  reason: string;
}

export interface Board {
  projects: BoardProject[];
  /**
   * A project whose read failed. It is NEVER folded into `projects` with an
   * empty lane list: "I could not look" and "there is nothing there" are
   * opposite answers, and a readout that merges them reports a quiet all-clear
   * over a repository it never reached.
   */
  unreachable: BoardUnreachable[];
  claimsRead: boolean;
  summary: {
    projects: number;
    unreachable: number;
    lanes: number;
  } & Record<LanePhase, number>;
}

export function emptyCounts(): Record<LanePhase, number> {
  return {
    "needs-operator": 0,
    "in-flight": 0,
    available: 0,
    done: 0,
    outside: 0,
    defective: 0,
  };
}

export function countPhases(lanes: readonly BoardLane[]) {
  const counts = emptyCounts();
  for (const lane of lanes) counts[lane.phase] += 1;
  return counts;
}

export function summarise(
  projects: readonly BoardProject[],
  unreachable: readonly BoardUnreachable[],
): Board["summary"] {
  const totals = emptyCounts();
  let lanes = 0;
  for (const project of projects) {
    lanes += project.lanes.length;
    for (const phase of lanePhases) totals[phase] += project.counts[phase];
  }
  return {
    projects: projects.length,
    unreachable: unreachable.length,
    lanes,
    ...totals,
  };
}

/**
 * The one line the operator reads. Ordered by what demands attention: what is
 * unreachable first, because an unread repository is the widest unknown on the
 * board and a clean-looking summary over one is a lie.
 */
export function headline(board: Board): string {
  const parts: string[] = [];
  if (board.summary.unreachable > 0) {
    parts.push(`${board.summary.unreachable} unreachable`);
  }
  parts.push(`${board.summary["needs-operator"]} need you`);
  if (board.summary.defective > 0) {
    parts.push(`${board.summary.defective} defective`);
  }
  const abandoned = board.projects
    .flatMap((project) => project.lanes)
    .filter((lane) => lane.claim === "abandoned").length;
  if (abandoned > 0) parts.push(`${abandoned} abandoned`);
  const spendWarnings = board.projects
    .flatMap((project) => project.lanes)
    .filter(
      (lane) =>
        lane.spend?.state === "present" &&
        ["warning", "cap-reached"].includes(lane.spend.value.budget),
    ).length;
  if (spendWarnings > 0) parts.push(`${spendWarnings} spend warnings`);
  parts.push(`${board.summary["in-flight"]} in flight`);
  parts.push(`${board.summary.available} available`);
  if (!board.claimsRead) parts.push("claims not read");
  return parts.join(", ");
}

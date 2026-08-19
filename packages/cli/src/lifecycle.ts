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
    "ready-to-ship": ["merge-queued", "merged", "parked"],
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

export function stateFromLabels(labels: readonly string[]): LifecycleState {
  const states = labels
    .filter((label) => label.startsWith("status:"))
    .map((label) => label.slice("status:".length))
    .filter((state): state is LifecycleState =>
      (lifecycleStates as readonly string[]).includes(state),
    );
  if (states.length !== 1) {
    throw new OutcomeError(
      "MALFORMED",
      "Expected exactly one valid status label",
      { labels, states },
    );
  }
  return states[0]!;
}

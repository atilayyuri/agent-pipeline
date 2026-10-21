import { describe, expect, it } from "vitest";
import {
  allowedTransitions,
  assertTransition,
  lifecycleStates,
  routeState,
  stateFromLabels,
} from "../src/lifecycle.js";

describe("lifecycle", () => {
  it("allows only explicit transitions", () => {
    expect(allowedTransitions("ready-for-agent")).toContain("claimed");
    expect(allowedTransitions("ready-to-ship")).toContain("review");
    expect(() => assertTransition("ready-for-agent", "merged")).toThrow(
      /not allowed/,
    );
  });

  it("defaults a missing status label to needs-triage", () => {
    expect(stateFromLabels([])).toBe("needs-triage");
  });

  it("fails closed on conflicting or unknown status labels", () => {
    expect(() =>
      stateFromLabels(["status:claimed", "status:building"]),
    ).toThrow(/exactly one/);
    expect(() =>
      stateFromLabels(["status:claimed", "status:unrecognised"]),
    ).toThrow(/exactly one/);
    expect(() => stateFromLabels(["status:unrecognised"])).toThrow(
      /exactly one/,
    );
  });
});

describe("lane routing", () => {
  it("names an actor for every state, or a reason to stop", () => {
    for (const state of lifecycleStates) {
      const route = routeState(state);
      if (route.kind === "role") {
        expect(route.role.length).toBeGreaterThan(0);
      } else {
        expect(route.reason.length).toBeGreaterThan(0);
      }
    }
  });

  it("stops on the states that belong to a human, and only those", () => {
    const stops = lifecycleStates.filter(
      (state) => routeState(state).kind === "stop",
    );
    expect(stops).toEqual([
      "ready-for-human",
      "merge-queued",
      "merged",
      "parked",
    ]);
  });

  it("sends a fresh issue to triage rather than to a builder", () => {
    expect(routeState(stateFromLabels([]))).toEqual({
      kind: "role",
      role: "triager",
    });
  });

  it("routes repair back to a builder, never to a reviewer", () => {
    expect(routeState("repair")).toEqual({ kind: "role", role: "builder" });
    expect(routeState("review")).toEqual({ kind: "role", role: "reviewer" });
  });
});

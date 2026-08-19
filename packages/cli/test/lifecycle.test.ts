import { describe, expect, it } from "vitest";
import {
  allowedTransitions,
  assertTransition,
  stateFromLabels,
} from "../src/lifecycle.js";

describe("lifecycle", () => {
  it("allows only explicit transitions", () => {
    expect(allowedTransitions("ready-for-agent")).toContain("claimed");
    expect(() => assertTransition("ready-for-agent", "merged")).toThrow(
      /not allowed/,
    );
  });

  it("fails closed on missing or conflicting status labels", () => {
    expect(() => stateFromLabels([])).toThrow(/exactly one/);
    expect(() =>
      stateFromLabels(["status:claimed", "status:building"]),
    ).toThrow(/exactly one/);
  });
});

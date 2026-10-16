import { describe, expect, it } from "vitest";
import { enforceManagedPolicy } from "../src/managed-policy.js";

describe("managed-role CLI policy", () => {
  it.each([
    ["reviewer", ["build", "open-pr", "--issue", "1"]],
    ["builder", ["review", "post", "--pr", "1"]],
    ["planner", ["plan-epic", "approve", "--issue", "1"]],
    ["orchestrator", ["ship", "enqueue", "--pr", "1"]],
    ["builder", ["decide", "record"]],
    // A worker that swept would mark strandings announced before the
    // operator's scheduled sweep could report them.
    ["builder", ["sweep"]],
    ["reviewer", ["sweep", "--dry-run"]],
    ["reviewer", ["integration", "install"]],
    ["builder", ["agent", "run", "--role", "reviewer"]],
    ["unknown-role", ["board"]],
    ["", ["board"]],
    ["reviewer", ["review", "scope", "--pr", "1", "--force"]],
  ])("denies %s running %j", async (role, args) => {
    await expect(enforceManagedPolicy(args, role)).rejects.toMatchObject({
      outcome: { code: "UNAUTHORIZED" },
    });
  });

  it.each([
    "triager",
    "planner",
    "plan-checker",
    "builder",
    "reviewer",
    "ci-healer",
    "shipper",
  ])("denies %s resetting retry budgets", async (role) => {
    await expect(
      enforceManagedPolicy(
        ["retry", "reset", "--issue", "1", "--reason", "retry"],
        role,
      ),
    ).rejects.toMatchObject({ outcome: { code: "UNAUTHORIZED" } });
  });

  it.each([
    ["reviewer", ["review", "scope", "--pr", "1"]],
    ["builder", ["claim", "renew", "--issue", "1", "--lane-nonce", "nonce"]],
    ["builder", ["docs", "agents"]],
  ])("shares the hook allowlist for %s running %j", async (role, args) => {
    await expect(enforceManagedPolicy(args, role)).resolves.toBeUndefined();
  });
});

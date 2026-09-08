import path from "node:path";
import { pathToFileURL } from "node:url";
import { discoverBundledRoot, moduleDirectory } from "./bundled.js";
import { OutcomeError } from "./outcome.js";

interface ManagedPolicyModule {
  evaluatePipelineArguments(
    args: readonly string[],
    role: string,
    environment: Readonly<Record<string, string | undefined>>,
  ): unknown;
}

function isManagedPolicy(value: unknown): value is ManagedPolicyModule {
  return (
    value !== null &&
    typeof value === "object" &&
    "evaluatePipelineArguments" in value &&
    typeof value.evaluatePipelineArguments === "function"
  );
}

export async function enforceManagedPolicy(
  args: readonly string[],
  role: string,
  environment: Readonly<Record<string, string | undefined>> = process.env,
): Promise<void> {
  const root = await discoverBundledRoot(moduleDirectory());
  if (root === undefined) {
    throw new OutcomeError(
      "NOT_FOUND",
      "The managed-role command policy is missing; reinstall the CLI",
    );
  }
  const policy: unknown = await import(
    pathToFileURL(path.join(root, "plugin/scripts/bash-policy.mjs")).href
  );
  if (!isManagedPolicy(policy)) {
    throw new OutcomeError("MALFORMED", "The managed-role policy is invalid");
  }
  const decision: unknown = policy.evaluatePipelineArguments(
    args,
    role,
    environment,
  );
  if (
    decision === null ||
    typeof decision !== "object" ||
    !("allowed" in decision) ||
    typeof decision.allowed !== "boolean" ||
    !("reason" in decision) ||
    typeof decision.reason !== "string"
  ) {
    throw new OutcomeError(
      "MALFORMED",
      "The managed-role policy returned an invalid decision",
    );
  }
  if (!decision.allowed) {
    throw new OutcomeError("UNAUTHORIZED", decision.reason);
  }
}

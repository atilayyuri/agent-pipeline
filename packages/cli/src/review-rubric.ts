import { readFile } from "node:fs/promises";
import path from "node:path";
import { discoverBundledRoot, moduleDirectory } from "./bundled.js";
import { OutcomeError } from "./outcome.js";

export async function reviewRubric(
  tier: "full" | "trivial",
  from = moduleDirectory(),
  namespace?: string,
): Promise<string> {
  const root = await discoverBundledRoot(from);
  if (root === undefined) {
    throw new OutcomeError(
      "NOT_FOUND",
      "The installed pipeline has no review rubric; reinstall the complete release",
    );
  }
  const filename =
    namespace === "governance"
      ? "governance.md"
      : tier === "trivial"
        ? "trivial.md"
        : "full.md";
  return await readFile(
    path.join(root, "plugin", "skills", "review", "references", filename),
    "utf8",
  );
}

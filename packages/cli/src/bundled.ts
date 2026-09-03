import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { OutcomeError } from "./outcome.js";

/**
 * Files that ship with the pipeline and are addressable by name, so nothing has
 * to name a machine-local path. A path like `~/.local/share/agent-pipeline/...`
 * in a committed file is both wrong on another machine and an operator-detail
 * leak, which is why the target repository points at a VERB instead.
 */
export const bundledDocs = {
  agents: "AGENTS.md",
  operator: "OPERATOR.md",
  roadmap: "ROADMAP.md",
  readme: "README.md",
} as const;

export type BundledDoc = keyof typeof bundledDocs;

async function isDirectory(target: string): Promise<boolean> {
  try {
    return (await stat(target)).isDirectory();
  } catch {
    return false;
  }
}

async function isFile(target: string): Promise<boolean> {
  try {
    return (await stat(target)).isFile();
  } catch {
    return false;
  }
}

/**
 * Walks up from a starting directory looking for the pipeline's own root, which
 * is the directory carrying `AGENTS.md`.
 *
 * **The walk stops at a `node_modules` boundary.** When the CLI is installed as
 * a dependency its module path is `<project>/node_modules/@scope/cli/dist`, and
 * escaping that boundary would find the HOST PROJECT's files and serve them as
 * the pipeline's own. Stopping means an installed copy finds nothing and says
 * so, rather than confidently reporting a target repository's own document as
 * the pipeline's contract.
 */
export async function discoverBundledRoot(
  from: string,
  marker = bundledDocs.agents,
): Promise<string | undefined> {
  let current = from;
  for (let depth = 0; depth < 12; depth += 1) {
    if (path.basename(current) === "node_modules") return undefined;
    if (await isFile(path.join(current, marker))) return current;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return undefined;
}

/** The same walk, for a directory marker such as the decision corpus. */
export async function discoverBundledDirectory(
  from: string,
  marker: string,
): Promise<string | undefined> {
  let current = from;
  for (let depth = 0; depth < 12; depth += 1) {
    if (path.basename(current) === "node_modules") return undefined;
    const candidate = path.join(current, marker);
    if (await isDirectory(candidate)) return candidate;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return undefined;
}

export function moduleDirectory(): string {
  return path.dirname(fileURLToPath(import.meta.url));
}

export async function readBundledDoc(
  doc: BundledDoc,
  from: string = moduleDirectory(),
): Promise<{ path: string; text: string }> {
  const root = await discoverBundledRoot(from);
  if (root === undefined) {
    throw new OutcomeError(
      "NOT_FOUND",
      "The pipeline's bundled documents could not be located",
      {
        searchedFrom: from,
        remedy:
          "This copy of the CLI was installed without its documents; reinstall from a checkout that carries them",
      },
    );
  }
  const target = path.join(root, bundledDocs[doc]);
  if (!(await isFile(target))) {
    throw new OutcomeError("NOT_FOUND", `Bundled document is missing: ${doc}`, {
      expected: target,
    });
  }
  return { path: target, text: await readFile(target, "utf8") };
}

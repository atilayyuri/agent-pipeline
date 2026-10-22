#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { globSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parsers } from "prettier/plugins/markdown";

const operatorDocuments = new Set(["OPERATOR.md", "README.md", "AGENTS.md"]);
const nonPathCode = new Set([
  "base..head",
  "lifecycle.statusAliases",
  "worktreeSetup.paths",
  "proven.unreachable",
  ...[
    "actorIndependenceEnforced",
    "allowedStates",
    "assertedDigest",
    "authenticationMode",
    "ciFindings",
    "commentId",
    "commits",
    "dirty",
    "disallowedReviewers",
    "evidence.digest",
    "evidence.sha",
    "evidenceDigest",
    "execution",
    "fromStates",
    "headSha",
    "issue",
    "lanes",
    "missingVerdicts",
    "next",
    "observation",
    "output",
    "paths",
    "proposedAgents",
    "proposedConfig",
    "range.contentDigest",
    "repair",
    "request",
    "requested",
    "requiredNamespaces",
    "reviewVerdicts",
    "rubric",
    "shape",
    "statusLabels.present",
    "statusLabels.missing",
    "stop",
    "target",
    "tier",
    "unreachable",
    "untrusted.body",
    "verdict.actor",
    "verification",
    "verification.readingVerdict",
  ].map((field) => `data.${field}`),
]);

// These are optional runtime artifacts or examples in target repositories, not
// pointers into this checkout. Exceptions are exact names, never directory skips.
const nonRepositoryPointers = [
  {
    value: "CLAUDE.md",
    reason: "Optional guidance in the repository being operated on.",
    accepts: () => true,
  },
  {
    value: ".agent-pipeline/ledger.jsonl",
    reason: "Optional, untracked runtime state.",
    accepts: () => true,
  },
  {
    value: ".github/copilot-instructions.md",
    reason:
      "Optional target-repository instructions, proposed only when already present.",
    accepts: (file) =>
      file === "OPERATOR.md" || file === "plugin/skills/onboard/SKILL.md",
  },
  {
    value: "pack.md",
    reason: "Example of an operator-created handoff file.",
    accepts: (file) => file === "OPERATOR.md",
  },
  {
    value: ".github/CODEOWNERS",
    reason: "Destination of the target-repository installation template.",
    accepts: (file) => file === "README.md",
  },
  {
    value: ".github/required-checks.json",
    reason: "Destination of the target-repository installation template.",
    accepts: (file) => file === "README.md",
  },
  {
    value: "atilayyuri/agent-pipeline",
    reason: "GitHub repository identity, not a checkout path.",
    accepts: (file) => file === "README.md",
  },
];

export function trackedMarkdown(root) {
  const output = execFileSync("git", ["ls-files", "--cached", "-z"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  return [
    ...new Set(output.split("\0").filter((file) => file.endsWith(".md"))),
  ].sort();
}

function within(root, target) {
  const relative = path.relative(root, target);
  return (
    relative === "" ||
    (!path.isAbsolute(relative) &&
      relative !== ".." &&
      !relative.startsWith(`..${path.sep}`))
  );
}

function targetError(root, target) {
  if (!within(root, target)) return "escapes the repository";
  try {
    statSync(target);
    return within(root, realpathSync(target))
      ? undefined
      : "symlink escapes the repository";
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes(error.code)) return "does not exist";
    throw error;
  }
}

function* nodes(tree) {
  yield tree;
  for (const child of tree.children ?? []) yield* nodes(child);
}

function isPointer(value) {
  // Absolute/home paths, URLs, CLI options, placeholders, versions and known API
  // fields are not repository-relative paths. Use ./ for ambiguous bare names.
  if (
    nonPathCode.has(value) ||
    /^(?:[/~]|[a-z][a-z0-9+.-]*:|--)/i.test(value) ||
    /[<>{}$\r\n]/.test(value) ||
    /^\d+(?:\.\d+)+$/.test(value)
  ) {
    return false;
  }
  return (
    /^(?:\.{1,2}\/|[^\s/]+\/)/.test(value) ||
    /^[.\w-]+\.[a-z][\w-]*$/i.test(value)
  );
}

export async function checkDocumentation(root, files = trackedMarkdown(root)) {
  root = realpathSync(root);
  if (files.length === 0)
    throw new Error("Documentation scan found zero .md files");

  const pointerFiles = files.filter(
    (file) => operatorDocuments.has(file) || /^plugin\/.*\.md$/.test(file),
  );
  if (pointerFiles.length === 0) {
    throw new Error("Documentation pointer scan found zero files");
  }

  const errors = [];
  const counts = { files: files.length, links: 0, pointers: 0, exceptions: 0 };
  for (const file of files) {
    const source = path.resolve(root, file);
    const sourceError = targetError(root, source);
    if (sourceError) throw new Error(`${file}: source ${sourceError}`);
    // Reuse the installed CommonMark/GFM parser rather than treating code blocks
    // and reference links as regular-expression matches.
    const tree = await parsers.markdown.parse(readFileSync(source, "utf8"), {});
    if (tree?.type !== "root" || !Array.isArray(tree.children)) {
      throw new Error(`${file}: Markdown parser returned an invalid tree`);
    }

    for (const node of nodes(tree)) {
      const location = `${file}:${node.position?.start.line ?? 1}`;
      if (["link", "image", "definition"].includes(node.type)) {
        const url = node.url;
        if (typeof url !== "string") {
          throw new Error(`${location}: Markdown link has no URL`);
        }
        if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(url)) continue;
        // Query strings and fragments do not change the on-disk target.
        const pathname = url.split(/[?#]/, 1)[0];
        if (pathname === "") continue;
        let decoded;
        try {
          decoded = decodeURIComponent(pathname);
        } catch (error) {
          throw new Error(`${location}: invalid encoded link ${url}`, {
            cause: error,
          });
        }
        const target = decoded.startsWith("/")
          ? path.resolve(root, `.${decoded}`)
          : path.resolve(path.dirname(source), decoded);
        counts.links += 1;
        const problem = targetError(root, target);
        if (problem) errors.push(`${location}: link ${url} ${problem}`);
      }

      if (
        node.type === "inlineCode" &&
        pointerFiles.includes(file) &&
        isPointer(node.value)
      ) {
        const value = node.value;
        const exception = nonRepositoryPointers.find(
          (entry) => entry.value === value && entry.accepts(file),
        );
        if (exception) {
          counts.exceptions += 1;
          continue;
        }
        counts.pointers += 1;
        const target = path.resolve(root, value);
        let problem = targetError(root, target);
        if (within(root, target) && /[*?[]/.test(value)) {
          const matches = globSync(value, { cwd: root });
          problem =
            matches.length === 0
              ? "matches zero paths"
              : matches
                  .map((match) => targetError(root, path.resolve(root, match)))
                  .find(Boolean);
        }
        if (problem) errors.push(`${location}: pointer ${value} ${problem}`);
      }
    }
  }

  if (errors.length > 0) {
    throw new Error(`Documentation check failed:\n${errors.join("\n")}`);
  }
  return counts;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  const result = await checkDocumentation(
    fileURLToPath(new URL("../", import.meta.url)),
  );
  console.log(
    `Validated ${result.files} tracked Markdown files, ${result.links} local links and ${result.pointers} repository pointers (${result.exceptions} documented non-repository examples).`,
  );
}

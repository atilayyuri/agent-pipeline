#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const shapes = [
  {
    name: "macOS home path",
    // Do not mistake the end of a scheme or hostname for a drive letter.
    pattern: /(?<!(?<![a-z])[a-z]:)\/Users\/[^/\\\s]+\//gi,
  },
  {
    name: "Linux home path",
    pattern: /\/home\/[^/\\\s]+\//g,
  },
  {
    name: "Windows profile path",
    pattern: /(?<![a-z])[a-z]:(?:\/|\\+)Users(?:\/|\\+)[^/\\\s]+(?:\/|\\+)/gi,
  },
];

// Assemble the exact placeholder so the guard can scan its own source.
const exceptions = [
  {
    value: ["", "Users", "you", ""].join("/"),
    file: "docs/operations/managed-runtime.md",
    reason:
      "Deliberate home-directory placeholder in the launchd plist example.",
  },
];

function trackedFiles(root) {
  const output = execFileSync("git", ["ls-files", "-z"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  const files = [...new Set(output.split("\0").filter(Boolean))].sort();
  if (files.length === 0) {
    throw new Error("Leak scan found zero tracked files");
  }
  return files;
}

export function checkLeaks(root) {
  const files = trackedFiles(root);
  const result = {
    files: files.length,
    binaryFiles: 0,
    exceptions: 0,
    errors: [],
  };
  for (const file of files) {
    const content = readFileSync(path.join(root, file));
    if (content.includes(0)) {
      result.binaryFiles += 1;
      continue;
    }
    const lines = content.toString("utf8").split("\n");
    for (const [index, line] of lines.entries()) {
      for (const { name, pattern } of shapes) {
        for (const match of line.matchAll(pattern)) {
          if (
            exceptions.some(
              (entry) => entry.value === match[0] && entry.file === file,
            )
          ) {
            result.exceptions += 1;
          } else {
            result.errors.push(`${file}:${index + 1}: ${name}`);
          }
        }
      }
    }
  }
  return result;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  const result = checkLeaks(process.cwd());
  console.log(
    `Scanned ${result.files} tracked files (${result.binaryFiles} binary files skipped, ${result.exceptions} documented exceptions).`,
  );
  if (result.errors.length > 0) {
    console.error(result.errors.join("\n"));
    process.exitCode = 1;
  }
}

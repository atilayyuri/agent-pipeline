#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const requiredTaxonomy = {
  type: [
    "type:bug",
    "type:feature",
    "type:maintenance",
    "type:architecture",
    "type:epic",
  ],
  priority: ["priority:p0", "priority:p1", "priority:p2", "priority:p3"],
  review: [
    "review:required",
    "review:changes-requested",
    "review:human-required",
  ],
};

function option(name, fallback) {
  const index = process.argv.indexOf(name);
  if (index === -1) return fallback;
  const value = process.argv[index + 1];
  if (value === undefined || value.startsWith("--")) {
    throw new Error(`${name} requires a value`);
  }
  return value;
}

const manifestPath = option("--manifest", "templates/github/labels.json");
const lifecycleModulePath = option(
  "--lifecycle-module",
  "packages/cli/dist/index.js",
);
const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
const lifecycleModule = await import(
  pathToFileURL(path.resolve(lifecycleModulePath)).href
);

if (manifest.schemaVersion !== 1 || !Array.isArray(manifest.labels)) {
  throw new Error("unsupported label manifest");
}
if (!Array.isArray(lifecycleModule.lifecycleStates)) {
  throw new Error("CLI module does not export lifecycleStates");
}

const names = manifest.labels.map((label) => label.name);
if (new Set(names).size !== names.length) {
  throw new Error("label names must be unique");
}

const actualStatuses = names.filter((name) => name.startsWith("status:"));
const expectedStatuses = lifecycleModule.lifecycleStates.map(
  (state) => `status:${state}`,
);
if (JSON.stringify(actualStatuses) !== JSON.stringify(expectedStatuses)) {
  throw new Error(
    `status labels must exactly match CLI lifecycleStates\nexpected: ${JSON.stringify(expectedStatuses)}\nactual: ${JSON.stringify(actualStatuses)}`,
  );
}

for (const [group, expected] of Object.entries(requiredTaxonomy)) {
  const actual = names.filter((name) => name.startsWith(`${group}:`));
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(
      `${group} labels do not match the required taxonomy\nexpected: ${JSON.stringify(expected)}\nactual: ${JSON.stringify(actual)}`,
    );
  }
}

const defaultConfig = lifecycleModule.createDefaultConfig("label-validation");
if (!names.includes(defaultConfig.release.authorizationLabel)) {
  throw new Error(
    `manifest is missing default release authorization label ${defaultConfig.release.authorizationLabel}`,
  );
}

console.log(
  `Validated ${actualStatuses.length} lifecycle labels and required type, priority, and review taxonomies.`,
);

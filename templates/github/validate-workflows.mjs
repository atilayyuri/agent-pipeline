#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

const requireFromCli = createRequire(
  pathToFileURL(path.resolve("packages/cli/package.json")),
);
const YAML = requireFromCli("yaml");

const workflowRoots = [
  ".github/workflows",
  "templates/github/workflows",
  "templates/github/distribution-workflows",
];

function filesIn(directory) {
  if (!fs.existsSync(directory)) return [];
  return fs
    .readdirSync(directory)
    .filter((name) => name.endsWith(".yml"))
    .map((name) => path.join(directory, name));
}

function fail(message) {
  throw new Error(message);
}

for (const file of workflowRoots.flatMap(filesIn)) {
  const text = fs.readFileSync(file, "utf8");
  const workflow = YAML.parse(text);
  if (
    typeof workflow?.name !== "string" ||
    typeof workflow?.on !== "object" ||
    typeof workflow?.jobs !== "object"
  ) {
    fail(`${file}: workflow requires name, on, and jobs`);
  }

  for (const [jobName, job] of Object.entries(workflow.jobs)) {
    if (job.uses === undefined && typeof job["timeout-minutes"] !== "number") {
      fail(`${file}:${jobName}: executable jobs require timeout-minutes`);
    }
    for (const step of job.steps ?? []) {
      if (typeof step.uses === "string" && !/@[0-9a-f]{40}$/.test(step.uses)) {
        fail(
          `${file}:${jobName}: action reference is not pinned: ${step.uses}`,
        );
      }
      if (
        typeof step.run === "string" &&
        step.shell === "bash" &&
        !step.run.trimStart().startsWith("set -Eeuo pipefail")
      ) {
        fail(`${file}:${jobName}: bash steps must enable strict mode first`);
      }
    }
    // A `./`-prefixed reusable workflow resolves inside this repository at the
    // caller's own commit, so it is pinned by construction — more tightly than
    // a SHA, which could name a different repository. Everything else must
    // carry one.
    if (
      typeof job.uses === "string" &&
      !job.uses.startsWith("./") &&
      !/@[0-9a-f]{40}$/.test(job.uses)
    ) {
      fail(`${file}:${jobName}: reusable workflow reference is not pinned`);
    }
  }

  for (const [permission, access] of Object.entries(
    workflow.permissions ?? {},
  )) {
    if (access !== "read") {
      fail(`${file}: permission ${permission} must be read-only`);
    }
  }
}

const checksManifest = JSON.parse(
  fs.readFileSync("templates/github/required-checks.json", "utf8"),
);
const ruleset = JSON.parse(
  fs.readFileSync("templates/github/rulesets/default-branch.json", "utf8"),
);
const rulesetChecks = ruleset.rules
  .find((rule) => rule.type === "required_status_checks")
  .parameters.required_status_checks.map((check) => check.context);
const requiredChecks = checksManifest.checks.filter(
  (check) => check.rulesetRequired,
);

if (requiredChecks.some((check) => check.mergeGroup !== true)) {
  fail("every ruleset-required check must declare mergeGroup: true");
}
if (
  JSON.stringify([...rulesetChecks].sort()) !==
  JSON.stringify(requiredChecks.map((check) => check.context).sort())
) {
  fail(
    "ruleset contexts must exactly match merge-group-capable manifest checks",
  );
}
for (const check of requiredChecks) {
  const templatePath = path.join("templates/github", check.workflow.slice(8));
  const workflowText = fs.readFileSync(templatePath, "utf8");
  if (!/^\s{2}merge_group:\s*$/m.test(workflowText)) {
    fail(`${templatePath}: required workflow does not trigger on merge_group`);
  }
}

const queueRules = ruleset.rules.filter((rule) => rule.type === "merge_queue");
if (queueRules.length !== 1) {
  fail("default ruleset must contain exactly one merge_queue rule");
}

const scopeWorkflow = fs.readFileSync(
  ".github/workflows/reusable-policy-scope-validation.yml",
  "utf8",
);
for (const marker of [
  "files.length >= 3000",
  "agent-pipeline",
  "review scope",
  'data.get("policySha") != os.environ["EXPECTED_BASE_SHA"]',
]) {
  if (!scopeWorkflow.includes(marker)) {
    fail(`base-policy scope workflow is missing marker: ${marker}`);
  }
}

const evidenceWorkflow = fs.readFileSync(
  ".github/workflows/reusable-evidence-validation.yml",
  "utf8",
);
for (const marker of [
  "VerificationEvidenceSchema",
  "evidenceDigest",
  "evidence.sha !== process.env.EXPECTED_SHA",
]) {
  if (!evidenceWorkflow.includes(marker)) {
    fail(`evidence workflow is missing canonical validation marker: ${marker}`);
  }
}

console.log(
  `Validated ${workflowRoots.flatMap(filesIn).length} workflows, merge-group checks, base-policy scope, and canonical evidence enforcement.`,
);

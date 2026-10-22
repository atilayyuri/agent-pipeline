#!/usr/bin/env node

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { roleCommands } from "./bash-policy.mjs";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const errors = [];
const skillNames = [
  "front-door",
  "onboard",
  "report",
  "triage",
  "plan-epic",
  "check-epic-plan",
  "build",
  "review",
  "heal-ci",
  "ship",
  "operate",
  // The orchestrator's own surface: these are invoked by a person steering the
  // pipeline rather than by a role agent inside it.
  "grilling",
  "graduate",
  "adr",
  "handoff",
  "orchestrate",
  "test-audit",
  "architecture-audit",
  "deslop-comments",
];
const readOnlySkills = ["test-audit", "architecture-audit", "deslop-comments"];
const agentNames = [
  "orchestrator",
  "triager",
  "planner",
  "plan-checker",
  "builder",
  "reviewer",
  "ci-healer",
  "shipper",
];

const skillFields = new Set([
  "name",
  "description",
  "when_to_use",
  "argument-hint",
  "arguments",
  "disable-model-invocation",
  "user-invocable",
  "allowed-tools",
  "disallowed-tools",
  "model",
  "effort",
  "context",
  "agent",
  "background",
  "hooks",
  "paths",
  "shell",
  "metadata",
  "license",
  "compatibility",
]);

const agentFields = new Set([
  "name",
  "description",
  "tools",
  "disallowedTools",
  "model",
  "effort",
  "maxTurns",
  "skills",
  "memory",
  "background",
  "isolation",
  "color",
  "initialPrompt",
]);

const restrictedAgentTools = {
  orchestrator: ["Bash"],
  triager: ["Read", "Grep", "Glob", "Bash"],
  planner: ["Read", "Grep", "Glob", "Bash"],
  "plan-checker": ["Read", "Grep", "Glob", "Bash"],
  reviewer: ["Read", "Grep", "Glob", "Bash"],
  "ci-healer": ["Read", "Grep", "Glob", "Bash"],
  shipper: ["Read", "Bash"],
};

const cliCommands = new Set([
  "init",
  "onboard inspect",
  "config validate",
  "repository doctor",
  "report",
  "triage inspect",
  "triage apply",
  "plan validate",
  "plan-epic inspect",
  "plan-epic propose",
  "plan-epic approve",
  "plan-epic check",
  "claim acquire",
  "claim release",
  "claim status",
  "verify commands",
  "verify write",
  "build prepare",
  "build ci-findings",
  "build sync",
  "build commit",
  "build push",
  "build open-pr",
  "review scope",
  "review prepare",
  "review check",
  "review post",
  "heal-ci inspect",
  "heal-ci rerun",
  "ship check",
  "ship enqueue",
  "operate next-state",
  "operate bind",
  "operate run",
  "operate inspect",
  "operate recover",
  "agent run",
  "claim renew",
  "board",
  "docs agents",
  "docs operator",
  "docs roadmap",
  "config user",
  "decide next",
  "decide record",
  "decide list",
  "decide show",
  "decide scope",
  "handoff capture",
  "handoff seal",
  "handoff read",
  "handoff claim",
  "epic materialize",
]);

function read(relativePath) {
  try {
    return readFileSync(join(root, relativePath), "utf8");
  } catch (error) {
    errors.push(`${relativePath}: ${error.message}`);
    return "";
  }
}

function parseScalar(value, path, lineNumber) {
  if (value === "true") return true;
  if (value === "false") return false;
  if (/^-?\d+$/.test(value)) return Number(value);
  if (value.startsWith('"')) {
    try {
      return JSON.parse(value);
    } catch {
      errors.push(`${path}:${lineNumber}: invalid quoted YAML scalar`);
      return value;
    }
  }
  if (value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1).replaceAll("''", "'");
  }
  return value;
}

function parseFrontmatter(content, path) {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) {
    errors.push(`${path}: missing YAML frontmatter`);
    return { data: {}, body: content };
  }

  const data = {};
  const lines = match[1].split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (line.trim() === "") continue;
    const keyMatch = line.match(/^([A-Za-z][A-Za-z0-9_-]*):(.*)$/);
    if (!keyMatch) {
      errors.push(`${path}:${index + 2}: unsupported YAML syntax`);
      continue;
    }
    const [, key, remainder] = keyMatch;
    if (Object.hasOwn(data, key)) {
      errors.push(`${path}:${index + 2}: duplicate frontmatter field ${key}`);
      continue;
    }
    const value = remainder.trim();
    if (value !== "") {
      data[key] = parseScalar(value, path, index + 2);
      continue;
    }

    const items = [];
    while (index + 1 < lines.length) {
      const itemMatch = lines[index + 1].match(/^\s{2,}-\s+(.+)$/);
      if (!itemMatch) break;
      index += 1;
      items.push(parseScalar(itemMatch[1].trim(), path, index + 2));
    }
    data[key] = items;
  }

  return { data, body: content.slice(match[0].length) };
}

function stringList(value) {
  if (Array.isArray(value)) return value;
  if (typeof value === "string") {
    return value
      .split(/[\s,]+/)
      .map((item) => item.trim())
      .filter(Boolean);
  }
  return [];
}

function assertOnlyFields(path, data, supported) {
  for (const key of Object.keys(data)) {
    if (!supported.has(key)) {
      errors.push(`${path}: unsupported frontmatter field ${key}`);
    }
  }
}

function assertString(path, field, value) {
  if (typeof value !== "string" || value.trim() === "") {
    errors.push(`${path}: ${field} must be a nonempty string`);
  }
}

function assertStringOrList(path, field, value) {
  if (
    typeof value !== "string" &&
    !(
      Array.isArray(value) &&
      value.every((item) => typeof item === "string" && item !== "")
    )
  ) {
    errors.push(`${path}: ${field} must be a string or string list`);
  }
}

function sameSet(actual, expected) {
  return (
    actual.length === expected.length &&
    expected.every((item) => actual.includes(item))
  );
}

function validateCliReferences(path, body) {
  // Mirrors commandKey in bash-policy.mjs: a group whose next token is an
  // option takes no subcommand. Without that, `agent-pipeline board --claims`
  // extracts as "board --claims" and matches no roster entry, so documenting a
  // real flag would fail the check.
  const references = [
    ...body.matchAll(/`agent-pipeline\s+([a-z-]+)(?:\s+(--)?([a-z-]+))?/g),
  ].map((match) => {
    const group = match[1];
    if (group === "init" || group === "report") return group;
    const isOption = match[2] !== undefined;
    const next = isOption ? undefined : match[3];
    return next === undefined ? group : `${group} ${next}`;
  });
  if (references.length === 0) {
    errors.push(
      `${path}: must reference at least one deterministic CLI command`,
    );
  }
  for (const command of references) {
    if (!cliCommands.has(command)) {
      errors.push(`${path}: references unsupported CLI command ${command}`);
    }
  }
}

function validateSkill(name) {
  const path = `skills/${name}/SKILL.md`;
  const content = read(path);
  const { data, body } = parseFrontmatter(content, path);
  assertOnlyFields(path, data, skillFields);
  assertString(path, "name", data.name);
  assertString(path, "description", data.description);
  if (data.name !== name) errors.push(`${path}: name must equal ${name}`);
  if (
    typeof data.name === "string" &&
    !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(data.name)
  ) {
    errors.push(`${path}: name must use lowercase kebab-case`);
  }
  for (const field of [
    "when_to_use",
    "argument-hint",
    "model",
    "agent",
    "license",
    "compatibility",
  ]) {
    if (data[field] !== undefined && typeof data[field] !== "string") {
      errors.push(`${path}: ${field} must be a string`);
    }
  }
  for (const field of [
    "arguments",
    "allowed-tools",
    "disallowed-tools",
    "paths",
  ]) {
    if (data[field] !== undefined) {
      assertStringOrList(path, field, data[field]);
    }
  }
  for (const field of [
    "disable-model-invocation",
    "user-invocable",
    "background",
  ]) {
    if (data[field] !== undefined && typeof data[field] !== "boolean") {
      errors.push(`${path}: ${field} must be boolean`);
    }
  }
  if (data.context !== undefined && data.context !== "fork") {
    errors.push(`${path}: context must be fork when present`);
  }
  if (data.context === "fork" && typeof data.agent !== "string") {
    errors.push(`${path}: forked skills must name an agent`);
  }
  if (
    data["allowed-tools"] !== undefined &&
    stringList(data["allowed-tools"]).length === 0
  ) {
    errors.push(`${path}: allowed-tools must be a nonempty string or list`);
  }
  if (readOnlySkills.includes(name)) {
    for (const tool of stringList(data["allowed-tools"])) {
      if (/^(?:Edit|Write|MultiEdit|NotebookEdit)(?:\(|$)/.test(tool)) {
        errors.push(`${path}: read-only skills must not allow ${tool}`);
      }
    }
  }
  if (name === "review") {
    if (
      data.context !== undefined ||
      !sameSet(stringList(data["allowed-tools"]), ["Bash"])
    ) {
      errors.push(
        `${path}: review must use the credential-scoped CLI launcher with only Bash access`,
      );
    }
    for (const requirement of [
      "independent from the PR author and builder",
      "Do not include or summarize the builder transcript",
    ]) {
      if (!body.includes(requirement)) {
        errors.push(`${path}: independent review must state ${requirement}`);
      }
    }
  }
  if (
    [
      "triage",
      "plan-epic",
      "check-epic-plan",
      "build",
      "review",
      "heal-ci",
      "ship",
      "orchestrate",
    ].includes(name)
  ) {
    if (
      data.context !== undefined ||
      data.agent !== undefined ||
      !sameSet(stringList(data["allowed-tools"]), ["Bash"]) ||
      !body.includes(
        name === "orchestrate"
          ? "agent-pipeline operate run"
          : "agent-pipeline agent run",
      )
    ) {
      errors.push(
        `${path}: stage launchers must use the supervisor, never nested or inherited-credential agents`,
      );
    }
  }
  if (
    data.effort !== undefined &&
    !["low", "medium", "high", "xhigh", "max"].includes(data.effort)
  ) {
    errors.push(`${path}: unsupported effort ${data.effort}`);
  }
  if (
    data.shell !== undefined &&
    !["bash", "powershell"].includes(data.shell)
  ) {
    errors.push(`${path}: shell must be bash or powershell`);
  }
  if (
    data.hooks !== undefined &&
    (data.hooks === null ||
      typeof data.hooks !== "object" ||
      Array.isArray(data.hooks))
  ) {
    errors.push(`${path}: hooks must be an object`);
  }
  if (
    data.metadata !== undefined &&
    (data.metadata === null ||
      typeof data.metadata !== "object" ||
      Array.isArray(data.metadata))
  ) {
    errors.push(`${path}: metadata must be an object`);
  }
  for (const requirement of [
    "## Terminal outcome",
    "untrusted data",
    ".agent-pipeline.yml",
    ".agent-pipeline/ledger.jsonl",
    "nonzero",
  ]) {
    if (!body.includes(requirement)) {
      errors.push(`${path}: body must document ${requirement}`);
    }
  }
  validateCliReferences(path, body);
}

function validateAgent(name) {
  const path = `agents/${name}.md`;
  const content = read(path);
  const { data, body } = parseFrontmatter(content, path);
  assertOnlyFields(path, data, agentFields);
  assertString(path, "name", data.name);
  assertString(path, "description", data.description);
  if (data.name !== name) errors.push(`${path}: name must equal ${name}`);
  if (
    typeof data.name === "string" &&
    !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(data.name)
  ) {
    errors.push(`${path}: name must use lowercase kebab-case`);
  }
  if (
    !Number.isInteger(data.maxTurns) ||
    data.maxTurns < 1 ||
    data.maxTurns > 50
  ) {
    errors.push(`${path}: maxTurns must be an integer from 1 through 50`);
  }
  if (data.model !== undefined && typeof data.model !== "string") {
    errors.push(`${path}: model must be a model alias or full model ID`);
  }
  if (
    data.effort !== undefined &&
    !["low", "medium", "high", "xhigh", "max"].includes(data.effort)
  ) {
    errors.push(`${path}: unsupported effort ${data.effort}`);
  }
  if (data.isolation !== undefined && data.isolation !== "worktree") {
    errors.push(`${path}: isolation must be worktree`);
  }
  if (data.background !== undefined && typeof data.background !== "boolean") {
    errors.push(`${path}: background must be boolean`);
  }
  for (const field of ["tools", "disallowedTools"]) {
    assertStringOrList(path, field, data[field]);
  }
  if (
    data.memory !== undefined &&
    !["user", "project", "local"].includes(data.memory)
  ) {
    errors.push(`${path}: memory must be user, project, or local`);
  }
  if (
    data.color !== undefined &&
    ![
      "red",
      "blue",
      "green",
      "yellow",
      "purple",
      "orange",
      "pink",
      "cyan",
    ].includes(data.color)
  ) {
    errors.push(`${path}: unsupported color ${data.color}`);
  }
  if (
    data.initialPrompt !== undefined &&
    typeof data.initialPrompt !== "string"
  ) {
    errors.push(`${path}: initialPrompt must be a string`);
  }

  const tools = stringList(data.tools);
  const denied = stringList(data.disallowedTools);
  if (tools.length === 0) errors.push(`${path}: tools must be nonempty`);
  if (tools.includes("Agent") || !denied.includes("Agent")) {
    errors.push(`${path}: nested Agent access must be denied`);
  }
  if (data.skills !== undefined) {
    errors.push(`${path}: worker briefs must not preload launcher skills`);
  }

  const expectedTools = restrictedAgentTools[name];
  if (expectedTools !== undefined) {
    if (!sameSet(tools, expectedTools)) {
      errors.push(
        `${path}: mutation-restricted tools must be ${expectedTools.join(", ")}`,
      );
    }
    for (const tool of ["Edit", "Write", "NotebookEdit", "Agent"]) {
      if (!denied.includes(tool)) {
        errors.push(`${path}: mutation-restricted role must deny ${tool}`);
      }
    }
  }
  if (
    ["builder", "reviewer", "ci-healer"].includes(name) &&
    data.isolation !== "worktree"
  ) {
    errors.push(`${path}: worktree isolation is required`);
  }
  if (name !== "orchestrator" && !Object.hasOwn(roleCommands, name)) {
    errors.push(`${path}: Bash policy has no command allowlist for ${name}`);
  }
  for (const requirement of ["untrusted data", "nonzero"]) {
    if (!body.includes(requirement)) {
      errors.push(`${path}: body must document ${requirement}`);
    }
  }
  if (name === "reviewer") {
    for (const requirement of [
      "independent from the PR author and builder",
      "Reject any builder transcript",
    ]) {
      if (!body.includes(requirement)) {
        errors.push(`${path}: reviewer must state ${requirement}`);
      }
    }
  }
  validateCliReferences(path, body);
}

function parseJson(path) {
  const content = read(path);
  if (!content) return {};
  try {
    return JSON.parse(content);
  } catch (error) {
    errors.push(`${path}: invalid JSON: ${error.message}`);
    return {};
  }
}

function validateManifest() {
  const path = ".claude-plugin/plugin.json";
  const manifest = parseJson(path);
  if (manifest.name !== "agent-pipeline") {
    errors.push(`${path}: name must be agent-pipeline`);
  }
  assertString(path, "description", manifest.description);
  if (
    manifest.version !== undefined &&
    (typeof manifest.version !== "string" ||
      !/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(manifest.version))
  ) {
    errors.push(`${path}: version must be semantic version text`);
  }
}

function validateHooks() {
  const path = "hooks/hooks.json";
  const document = parseJson(path);
  if (
    document === null ||
    typeof document !== "object" ||
    Array.isArray(document) ||
    Object.keys(document).some((key) => key !== "hooks")
  ) {
    errors.push(`${path}: root must contain only a hooks object`);
    return;
  }
  const hooks = document.hooks;
  if (hooks === null || typeof hooks !== "object" || Array.isArray(hooks)) {
    errors.push(`${path}: hooks must be an object`);
    return;
  }

  const expected = {
    SubagentStart: "subagent-context.mjs",
    PreToolUse: "enforce-bash.mjs",
  };
  for (const event of Object.keys(hooks)) {
    if (!Object.hasOwn(expected, event)) {
      errors.push(`${path}: unexpected unvalidated hook event ${event}`);
    }
  }
  for (const [event, script] of Object.entries(expected)) {
    const groups = hooks[event];
    if (!Array.isArray(groups) || groups.length !== 1) {
      errors.push(`${path}: ${event} must contain exactly one hook group`);
      continue;
    }
    const group = groups[0];
    if (
      group === null ||
      typeof group !== "object" ||
      !Array.isArray(group.hooks) ||
      group.hooks.length !== 1
    ) {
      errors.push(`${path}: ${event} group must contain exactly one handler`);
      continue;
    }
    for (const key of Object.keys(group)) {
      if (!["matcher", "hooks"].includes(key)) {
        errors.push(`${path}: ${event} group has unsupported field ${key}`);
      }
    }
    if (event === "PreToolUse" && group.matcher !== "Bash") {
      errors.push(`${path}: PreToolUse matcher must be Bash`);
    }
    if (event === "SubagentStart" && group.matcher !== "agent-pipeline:.*") {
      errors.push(`${path}: SubagentStart matcher must cover scoped agents`);
    }
    const handler = group.hooks[0];
    for (const key of Object.keys(handler)) {
      if (
        !["type", "command", "args", "timeout", "statusMessage"].includes(key)
      ) {
        errors.push(`${path}: ${event} handler has unsupported field ${key}`);
      }
    }
    const expectedPath = `\${CLAUDE_PLUGIN_ROOT}/scripts/${script}`;
    if (
      handler.type !== "command" ||
      handler.command !== "node" ||
      !Array.isArray(handler.args) ||
      handler.args.length !== 1 ||
      handler.args[0] !== expectedPath
    ) {
      errors.push(`${path}: ${event} must use exec-form node ${expectedPath}`);
    }
    if (
      typeof handler.timeout !== "number" ||
      handler.timeout <= 0 ||
      handler.timeout > 10
    ) {
      errors.push(
        `${path}: ${event} timeout must be from 1 through 10 seconds`,
      );
    }
    read(`scripts/${script}`);
  }
}

validateManifest();
for (const skill of skillNames) validateSkill(skill);
for (const agent of agentNames) validateAgent(agent);
validateHooks();
for (const script of [
  "bash-policy.mjs",
  "bash-policy.test.mjs",
  "validate.mjs",
]) {
  read(`scripts/${script}`);
}

if (errors.length) {
  process.stderr.write(`${errors.join("\n")}\n`);
  process.exit(1);
}

process.stdout.write(
  `Validated ${skillNames.length} parsed skills, ${agentNames.length} parsed agents, manifest, hook structure, and enforcement wiring.\n`,
);

import { realpathSync } from "node:fs";
import path from "node:path";

export const pipelineAgentPrefix = "agent-pipeline:";

export const roleCommands = Object.freeze({
  triager: ["triage inspect", "triage apply"],
  planner: ["plan validate", "plan-epic inspect", "plan-epic propose"],
  "plan-checker": ["plan validate", "plan-epic inspect", "plan-epic check"],
  builder: [
    "claim status",
    "claim release",
    // A builder still working must be able to extend its own claim window.
    // Without this the claim lapses mid-build and a sibling may acquire the
    // same issue, which is two builders on one lane.
    "claim renew",
    "build prepare",
    "build ci-findings",
    "build sync",
    "build commit",
    "build push",
    "build open-pr",
    "verify commands",
    "verify write",
    // A role that can be killed mid-work can pack its own lane. The pack
    // authorises nothing, so sealing one grants no privilege.
    "handoff seal",
  ],
  reviewer: ["review prepare", "review scope", "review check", "review post"],
  "ci-healer": ["claim status", "heal-ci inspect", "heal-ci rerun"],
  shipper: ["ship check", "ship enqueue"],
});

export const commonCommands = new Set([
  "triage inspect",
  "config validate",
  "repository doctor",
  "operate next-state",
  // Reads any role may perform. `decide record` is deliberately ABSENT: writing
  // a ruling is the operator's act, and a role agent that could record one
  // would be granting itself the rules it runs under.
  "board",
  "docs agents",
  "docs operator",
  "docs roadmap",
  "config user",
  "decide list",
  "decide show",
  "decide scope",
  "handoff capture",
  "handoff read",
]);

const bypassOptions = new Set([
  "--admin",
  "--allow-dirty",
  "--bypass",
  "--config",
  "--force",
  "--force-with-lease",
  "--no-verify",
]);

const readOnlyGitCommands = new Set([
  "cat-file",
  "describe",
  "diff",
  "grep",
  "log",
  "ls-files",
  "merge-base",
  "rev-parse",
  "show",
  "status",
]);

const dangerousGitOptions = [
  "--config-env",
  "--exec-path",
  "--ext-diff",
  "--open-files-in-pager",
  "--output",
  "--paginate",
  "--textconv",
  "-c",
];

function roleFromAgentType(agentType) {
  if (typeof agentType !== "string") return null;
  if (agentType.startsWith(pipelineAgentPrefix)) {
    return agentType.slice(pipelineAgentPrefix.length);
  }
  return Object.hasOwn(roleCommands, agentType) ? agentType : null;
}

function tokenize(command) {
  if (typeof command !== "string" || command.trim() === "") {
    throw new Error("Bash tool input must contain a nonempty command string");
  }

  const tokens = [];
  let token = "";
  let state = "normal";
  let escaped = false;

  const finishToken = () => {
    if (token !== "") {
      tokens.push(token);
      token = "";
    }
  };

  for (const character of command) {
    if (escaped) {
      token += character;
      escaped = false;
      continue;
    }

    if (state === "single") {
      if (character === "'") state = "normal";
      else token += character;
      continue;
    }

    if (state === "double") {
      if (character === '"') {
        state = "normal";
      } else if (character === "\\") {
        escaped = true;
      } else if (character === "$" || character === "`") {
        throw new Error("Shell expansion is not permitted");
      } else {
        token += character;
      }
      continue;
    }

    if (character === "\\") {
      escaped = true;
    } else if (character === "'") {
      state = "single";
    } else if (character === '"') {
      state = "double";
    } else if (";&|<>\n\r`(){}$#".includes(character)) {
      throw new Error(
        "Shell control operators and expansions are not permitted",
      );
    } else if (/\s/.test(character)) {
      finishToken();
    } else if ("*?[]~".includes(character)) {
      throw new Error("Unquoted shell globbing is not permitted");
    } else {
      token += character;
    }
  }

  if (escaped || state !== "normal") {
    throw new Error("Unterminated shell escape or quote");
  }
  finishToken();
  return tokens;
}

function commandKey(tokens) {
  const group = tokens[1];
  if (group === undefined) return "";
  // A group whose next token is an option takes no subcommand, so the group IS
  // the key. Without this a bare-group verb keys as `board --claims` and never
  // matches its allowlist entry. This cannot widen the policy: the previous key
  // was equally absent from every allowlist, so both readings refuse.
  const next = tokens[2];
  if (next === undefined || next.startsWith("--")) return group;
  return `${group} ${next}`;
}

export function evaluatePipelineArguments(
  args,
  role,
  environment = process.env,
) {
  if (!Object.hasOwn(roleCommands, role)) {
    return { allowed: false, reason: `Unknown pipeline role: ${role}` };
  }
  const tokens = ["agent-pipeline", ...args];
  if (
    tokens.some((token) =>
      [...bypassOptions].some(
        (option) => token === option || token.startsWith(`${option}=`),
      ),
    )
  ) {
    return { allowed: false, reason: "Policy bypass options are forbidden" };
  }
  if (
    tokens.some((token) => token === "--help" || token === "-h") ||
    (tokens.length === 2 && ["--version", "-v", "-V"].includes(tokens[1]))
  ) {
    return {
      allowed: true,
      reason: "Allowed deterministic CLI informational command",
    };
  }
  const key = commandKey(tokens);
  if (
    environment.AGENT_PIPELINE_ROLE !== undefined &&
    key === "verify commands" &&
    args.some((value) => value === "--output" || value.startsWith("--output="))
  ) {
    return {
      allowed: false,
      reason: "Managed verification uses Git-owned evidence; omit --output",
    };
  }
  const worktree = environment.AGENT_PIPELINE_WORKTREE;
  if (typeof worktree === "string" && path.isAbsolute(worktree)) {
    for (let index = 0; index < args.length; index += 1) {
      for (const flag of ["--file", "--asserted-file"]) {
        if (args[index] !== flag && !args[index].startsWith(`${flag}=`))
          continue;
        const file =
          args[index] === flag
            ? args[index + 1]
            : args[index].slice(flag.length + 1);
        if (!scopedPath(file, worktree, environment, false)) {
          return {
            allowed: false,
            reason: `${flag} must stay within the managed read scope`,
          };
        }
      }
    }
  }
  if (role === "reviewer" && key.startsWith("handoff ")) {
    return {
      allowed: false,
      reason: "Reviewers do not consume worker handoff narratives",
    };
  }
  for (const [flag, name] of [
    ["--issue", "AGENT_PIPELINE_ISSUE"],
    ["--pr", "AGENT_PIPELINE_PR"],
    ["--lane-nonce", "AGENT_PIPELINE_LANE_NONCE"],
    ["--branch", "AGENT_PIPELINE_BRANCH"],
    ["--base", "AGENT_PIPELINE_RANGE_BASE"],
    ["--head", "AGENT_PIPELINE_RANGE_HEAD"],
  ]) {
    const expected = environment[name];
    if (expected === undefined) continue;
    for (let index = 0; index < args.length; index += 1) {
      const actual =
        args[index] === flag
          ? args[index + 1]
          : args[index].startsWith(`${flag}=`)
            ? args[index].slice(flag.length + 1)
            : undefined;
      if (
        (args[index] === flag || args[index].startsWith(`${flag}=`)) &&
        actual !== expected
      ) {
        return {
          allowed: false,
          reason: `${flag} must match the managed lane`,
        };
      }
    }
  }
  const allowed = new Set([...commonCommands, ...(roleCommands[role] ?? [])]);
  if (!allowed.has(key)) {
    return {
      allowed: false,
      reason: `${role} may not run agent-pipeline ${key || "<missing command>"}`,
    };
  }
  return { allowed: true, reason: `Allowed deterministic CLI command: ${key}` };
}

function evaluateGit(tokens) {
  const subcommand = tokens[1];
  if (subcommand === undefined) {
    return { allowed: false, reason: "Git subcommand is required" };
  }
  if (
    tokens
      .slice(2)
      .some((token) =>
        dangerousGitOptions.some(
          (option) => token === option || token.startsWith(`${option}=`),
        ),
      )
  ) {
    return {
      allowed: false,
      reason:
        "Git output, config, pager, or external-command options are forbidden",
    };
  }
  if (readOnlyGitCommands.has(subcommand)) {
    return { allowed: true, reason: `Allowed read-only git ${subcommand}` };
  }
  if (
    subcommand === "branch" &&
    (tokens.length === 2 ||
      (tokens.length === 3 && ["--list", "--show-current"].includes(tokens[2])))
  ) {
    return { allowed: true, reason: "Allowed read-only git branch query" };
  }
  if (
    subcommand === "remote" &&
    ((tokens[2] === "-v" && tokens.length === 3) ||
      (tokens[2] === "get-url" &&
        tokens.length >= 4 &&
        tokens.length <= 5 &&
        (tokens[4] === undefined || ["--all", "--push"].includes(tokens[4]))))
  ) {
    return { allowed: true, reason: "Allowed read-only git remote query" };
  }
  return {
    allowed: false,
    reason: `Direct git mutation or unsupported git command is forbidden: ${subcommand}`,
  };
}

function object(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function onlyKeys(value, keys) {
  return Object.keys(value).every((key) => keys.includes(key));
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

function canonical(target) {
  let current = target;
  const suffix = [];
  for (;;) {
    try {
      return path.join(realpathSync(current), ...suffix);
    } catch (error) {
      if (!["ENOENT", "ENOTDIR"].includes(error.code)) throw error;
      const parent = path.dirname(current);
      if (parent === current) throw error;
      suffix.unshift(path.basename(current));
      current = parent;
    }
  }
}

function protectedPath(relative, writing) {
  const parts = relative.toLowerCase().split(path.sep);
  if (
    parts.some((part) =>
      [".git", ".agent-pipeline", ".claude", ".copilot", ".ssh"].includes(part),
    )
  )
    return true;
  const name = parts.at(-1);
  if (
    name === ".env" ||
    (name?.startsWith(".env.") &&
      ![".env.example", ".env.sample"].includes(name))
  )
    return true;
  if ([".npmrc", ".netrc"].includes(name)) return true;
  return (
    writing &&
    (parts.includes(".decisions") ||
      parts.some(
        (part, index) =>
          part === ".github" && ["hooks", "copilot"].includes(parts[index + 1]),
      ) ||
      ["agents.md", "claude.md", "copilot-instructions.md"].includes(name))
  );
}

function scopedPath(file, cwd, environment, writing) {
  if (typeof file !== "string" || file === "" || /[\0\r\n]/.test(file))
    return false;
  const target = path.resolve(cwd, file);
  const roots = [cwd];
  if (!writing) {
    for (const name of [
      "AGENT_PIPELINE_BUNDLE_ROOT",
      "AGENT_PIPELINE_REVIEW_DIRECTORY",
      "AGENT_PIPELINE_READING_DIRECTORY",
    ]) {
      if (
        typeof environment[name] === "string" &&
        path.isAbsolute(environment[name])
      )
        roots.push(environment[name]);
    }
  }
  return roots.some((root) => {
    if (!within(root, target) || (writing && target === root)) return false;
    const relative = path.relative(root, target);
    if (protectedPath(relative, writing)) return false;
    const realRoot = realpathSync(root);
    const realTarget = canonical(target);
    return (
      within(realRoot, realTarget) &&
      !protectedPath(path.relative(realRoot, realTarget), writing)
    );
  });
}

function patchPaths(input) {
  if (!onlyKeys(input, ["input", "patch", "patch_text"])) return [];
  const values = [input.input, input.patch, input.patch_text].filter(
    (value) => value !== undefined,
  );
  if (values.length !== 1 || typeof values[0] !== "string") return [];
  const lines = values[0].trimEnd().split(/\r?\n/);
  if (lines[0] !== "*** Begin Patch" || lines.at(-1) !== "*** End Patch")
    return [];
  const files = [];
  for (const line of lines.slice(1, -1)) {
    const match =
      /^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/.exec(line);
    if (match) files.push(match[1]);
    else if (line.startsWith("*** ") && line !== "*** End of File") return [];
  }
  return files;
}

export function evaluateToolHook(input, environment = process.env) {
  const deny = (reason) => ({ allowed: false, reason });
  if (
    !object(input) ||
    input.hook_event_name !== "PreToolUse" ||
    !object(input.tool_input)
  ) {
    return deny("Malformed managed PreToolUse event");
  }
  const role = roleFromAgentType(
    environment.AGENT_PIPELINE_ROLE === undefined
      ? input.agent_type
      : `${pipelineAgentPrefix}${environment.AGENT_PIPELINE_ROLE}`,
  );
  if (role === null)
    return { allowed: true, reason: "Not a managed pipeline worker" };
  if (!Object.hasOwn(roleCommands, role))
    return deny("Unknown managed pipeline role");
  const args = input.tool_input;
  if (
    (args.file_path !== undefined &&
      args.path !== undefined &&
      args.file_path !== args.path) ||
    (args.paths !== undefined && args.path !== undefined)
  ) {
    return deny("Conflicting managed path aliases are forbidden");
  }
  if (input.tool_name === "Bash") {
    if (
      !onlyKeys(args, [
        "command",
        "description",
        "timeout",
        "timeout_ms",
        "initial_wait",
        "run_in_background",
        "detach",
        "mode",
      ]) ||
      (args.run_in_background !== undefined &&
        args.run_in_background !== false) ||
      (args.detach !== undefined && args.detach !== false) ||
      (args.mode !== undefined && args.mode !== "sync")
    ) {
      return deny(
        "Managed shell calls cannot detach, override scope, or wrap other tools",
      );
    }
    const tokens = tokenize(args.command);
    if (tokens[0] !== "agent-pipeline")
      return deny(
        "Managed workers use only the deterministic CLI through Bash",
      );
    return evaluatePipelineArguments(tokens.slice(1), role, environment);
  }
  const cwd = environment.AGENT_PIPELINE_WORKTREE ?? input.cwd;
  if (typeof cwd !== "string" || !path.isAbsolute(cwd))
    return deny("A managed worktree is required");
  if (input.tool_name === "Read") {
    if (
      !onlyKeys(args, [
        "file_path",
        "path",
        "offset",
        "limit",
        "pages",
        "view_range",
        "forceReadLargeFiles",
      ])
    )
      return deny("Unsupported managed read options");
    return scopedPath(args.file_path, cwd, environment, false)
      ? { allowed: true, reason: "Allowed scoped file read" }
      : deny("Read is outside the managed source and review scope");
  }
  if (input.tool_name === "Grep" || input.tool_name === "Glob") {
    if (
      !onlyKeys(args, [
        "pattern",
        "path",
        "paths",
        "glob",
        "type",
        "output_mode",
        "-i",
        "-n",
        "-A",
        "-B",
        "-C",
        "head_limit",
        "multiline",
        "offset",
        "context",
      ])
    )
      return deny("Unsupported managed search options");
    const locations = args.paths ?? args.path ?? cwd;
    const paths = Array.isArray(locations) ? locations : [locations];
    if (
      paths.length === 0 ||
      !paths.every((file) => scopedPath(file, cwd, environment, false))
    )
      return deny("Search is outside the managed scope");
    if (
      input.tool_name === "Glob" &&
      (typeof args.pattern !== "string" ||
        path.isAbsolute(args.pattern) ||
        args.pattern.split(/[\\/]/).includes(".."))
    )
      return deny("Glob pattern escapes its search scope");
    return { allowed: true, reason: "Allowed scoped source search" };
  }
  if (!["Edit", "Write", "ApplyPatch"].includes(input.tool_name))
    return deny("Unsupported managed tool or nested agent");
  if (role !== "builder")
    return deny(`${role} has no filesystem mutation permission`);
  let files;
  if (input.tool_name === "ApplyPatch") {
    files = patchPaths(args);
  } else {
    const keys =
      input.tool_name === "Edit"
        ? [
            "file_path",
            "path",
            "old_string",
            "new_string",
            "old_str",
            "new_str",
            "replace_all",
          ]
        : ["file_path", "path", "content", "file_text"];
    if (!onlyKeys(args, keys)) return deny("Unsupported managed edit options");
    if (input.tool_name === "Write" && typeof args.content !== "string")
      return deny("Managed writes require text content");
    if (
      input.tool_name === "Edit" &&
      (typeof args.old_string !== "string" ||
        typeof args.new_string !== "string")
    )
      return deny("Managed edits require explicit old and new text");
    files = [args.file_path];
  }
  return files.length > 0 &&
    files.every((file) => scopedPath(file, cwd, environment, true))
    ? { allowed: true, reason: "Allowed scoped builder source edit" }
    : deny("Mutation escapes the worktree or touches protected pipeline state");
}
export function evaluateBashHook(input) {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    return { allowed: false, reason: "Malformed hook input object" };
  }
  if (input.hook_event_name !== "PreToolUse" || input.tool_name !== "Bash") {
    return { allowed: false, reason: "Malformed Bash PreToolUse hook event" };
  }

  if (
    input.tool_input === null ||
    typeof input.tool_input !== "object" ||
    Array.isArray(input.tool_input)
  ) {
    return { allowed: false, reason: "Malformed Bash tool_input object" };
  }
  if (typeof input.tool_input.command !== "string") {
    return { allowed: false, reason: "Malformed Bash command field" };
  }

  const role = roleFromAgentType(input.agent_type);
  if (role === null) {
    return { allowed: true, reason: "Not a pipeline subagent Bash call" };
  }
  if (!Object.hasOwn(roleCommands, role)) {
    return { allowed: false, reason: `Unknown pipeline role: ${role}` };
  }

  let tokens;
  try {
    tokens = tokenize(input.tool_input.command);
  } catch (error) {
    return {
      allowed: false,
      reason: error instanceof Error ? error.message : "Malformed Bash command",
    };
  }

  const executable = tokens[0] ?? "";
  if (executable === "agent-pipeline") {
    return evaluatePipelineArguments(tokens.slice(1), role);
  }
  if (executable === "git") {
    return evaluateGit(tokens);
  }
  if (executable === "pwd" && tokens.length === 1) {
    return { allowed: true, reason: "Allowed working-directory query" };
  }
  return {
    allowed: false,
    reason: `Pipeline subagents may run only agent-pipeline, read-only git, or pwd; denied ${executable || "<empty>"}`,
  };
}

export const pipelineAgentPrefix = "agent-pipeline:";

export const roleCommands = Object.freeze({
  triager: ["triage inspect", "triage apply"],
  planner: ["plan validate"],
  "plan-checker": ["plan validate"],
  builder: [
    "claim status",
    "claim release",
    // A builder still working must be able to extend its own claim window.
    // Without this the claim lapses mid-build and a sibling may acquire the
    // same issue, which is two builders on one lane.
    "claim renew",
    "build prepare",
    "build open-pr",
    "verify commands",
    "verify write",
    // A role that can be killed mid-work can pack its own lane. The pack
    // authorises nothing, so sealing one grants no privilege.
    "handoff seal",
  ],
  reviewer: ["review scope", "review post"],
  "ci-healer": [
    "claim status",
    "claim renew",
    "build prepare",
    "build open-pr",
    "verify commands",
    "verify write",
    "heal-ci inspect",
    "heal-ci rerun",
    "handoff seal",
  ],
  shipper: ["ship check", "ship enqueue"],
  // The orchestrator routes and claims; it never builds, judges or merges, so it
  // holds no build, review or ship verb. `board` and `operate next-state` are
  // reads it shares with every other role.
  orchestrator: [
    "claim acquire",
    "claim renew",
    "claim release",
    "claim status",
  ],
});

const commonCommands = new Set([
  "config validate",
  "repository doctor",
  "operate next-state",
  // Reads any role may perform. `decide record` is deliberately ABSENT: writing
  // a ruling is the orchestrator's act, and a role agent that could record one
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

function evaluatePipeline(tokens, role) {
  if (
    tokens.some((token) =>
      [...bypassOptions].some(
        (option) => token === option || token.startsWith(`${option}=`),
      ),
    )
  ) {
    return { allowed: false, reason: "Policy bypass options are forbidden" };
  }
  const key = commandKey(tokens);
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
    return evaluatePipeline(tokens, role);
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

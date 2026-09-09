import * as policy from "../../plugin/scripts/bash-policy.mjs";

const names = new Map([
  ["bash", "Bash"],
  ["shell", "Bash"],
  ["powershell", "Bash"],
  ["PowerShell", "Bash"],
  ["view", "Read"],
  ["read_file", "Read"],
  ["grep", "Grep"],
  ["rg", "Grep"],
  ["glob", "Glob"],
  ["edit", "Edit"],
  ["str_replace_editor", "Edit"],
  ["apply_patch", "Edit"],
  ["create", "Write"],
  ["write_file", "Write"],
  ["task", "Agent"],
  ["web_fetch", "WebFetch"],
  ["web_search", "WebSearch"],
  ["ask_user", "AskUserQuestion"],
]);

function object(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function normalizeToolInput(input, environment = process.env) {
  if (!object(input)) throw new Error("Malformed hook input object");
  const suppliedRole = environment.AGENT_PIPELINE_ROLE;
  const agentType = `agent-pipeline:${suppliedRole}`;
  if (
    (Object.hasOwn(input, "toolName") && Object.hasOwn(input, "tool_name")) ||
    (Object.hasOwn(input, "toolArgs") && Object.hasOwn(input, "tool_input"))
  ) {
    throw new Error("Ambiguous managed hook formats");
  }
  const name = input.toolName ?? input.tool_name;
  if (typeof name !== "string" || name.length === 0) {
    throw new Error("Malformed managed tool name");
  }
  let args = input.toolArgs ?? input.tool_input;
  if (typeof args === "string") {
    try {
      const parsed = JSON.parse(args);
      args =
        name === "apply_patch" && !object(parsed) ? { input: args } : parsed;
    } catch (error) {
      if (name !== "apply_patch") throw error;
      args = { input: args };
    }
  }
  if (!object(args)) throw new Error("Malformed managed tool arguments");
  if (
    input.hook_event_name !== undefined &&
    input.hook_event_name !== "PreToolUse"
  ) {
    throw new Error("Unexpected managed hook event");
  }
  const tool = names.get(name) ?? name;
  const patch =
    tool === "Edit" &&
    ["input", "patch", "patch_text"].some((key) => Object.hasOwn(args, key));
  if (["Read", "Edit", "Write"].includes(tool) && !patch) {
    const file = args.file_path ?? args.path;
    if (typeof file !== "string" || file.length === 0) {
      throw new Error("Managed file tools require an explicit path");
    }
    args = {
      ...args,
      file_path: file,
      ...(args.content === undefined && typeof args.file_text === "string"
        ? { content: args.file_text }
        : {}),
      ...(args.old_string === undefined && typeof args.old_str === "string"
        ? { old_string: args.old_str }
        : {}),
      ...(args.new_string === undefined && typeof args.new_str === "string"
        ? { new_string: args.new_str }
        : {}),
    };
  }
  return {
    hook_event_name: "PreToolUse",
    agent_type: agentType,
    tool_name: tool,
    tool_input: args,
    cwd: environment.AGENT_PIPELINE_WORKTREE ?? input.cwd,
  };
}

export function evaluateRuntimeInput(
  input,
  environment = process.env,
  runtime,
) {
  const managed = environment.AGENT_PIPELINE_ROLE !== undefined;
  if (!managed) return null;
  try {
    const normalized = normalizeToolInput(input, environment);
    const role = normalized.agent_type.slice("agent-pipeline:".length);
    if (!Object.hasOwn(policy.roleCommands, role)) {
      return { allowed: false, reason: "Unknown managed pipeline role" };
    }
    const evaluate =
      typeof policy.evaluateToolHook === "function"
        ? policy.evaluateToolHook
        : policy.evaluateBashHook;
    const patch =
      normalized.tool_name === "Edit" &&
      ["input", "patch", "patch_text"].some((key) =>
        Object.hasOwn(normalized.tool_input, key),
      );
    const decision = evaluate(
      patch ? { ...normalized, tool_name: "ApplyPatch" } : normalized,
    );
    if (
      !object(decision) ||
      typeof decision.allowed !== "boolean" ||
      typeof decision.reason !== "string"
    ) {
      throw new Error("Malformed managed policy decision");
    }
    // Copilot hook timeouts fall through to native permissions. A successful
    // Bash check must not broaden the launcher's narrow primary shell grant.
    return runtime === "copilot" &&
      normalized.tool_name === "Bash" &&
      decision.allowed
      ? null
      : decision;
  } catch {
    return { allowed: false, reason: "Malformed managed tool call" };
  }
}

export function hookOutput(runtime, decision) {
  if (decision === null) return {};
  const output = {
    permissionDecision: decision.allowed ? "allow" : "deny",
    permissionDecisionReason: decision.reason,
  };
  return runtime === "copilot"
    ? output
    : {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          ...output,
        },
      };
}

export function runHook(runtime) {
  let text = "";
  let finished = false;
  const finish = (decision) => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    process.stdout.write(`${JSON.stringify(hookOutput(runtime, decision))}\n`);
    process.stdin.destroy();
  };
  const malformed = () =>
    finish(
      process.env.AGENT_PIPELINE_ROLE === undefined
        ? null
        : {
            allowed: false,
            reason: "Malformed or incomplete managed hook input",
          },
    );
  const timer = setTimeout(malformed, 1_000);
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    text += chunk;
    if (Buffer.byteLength(text) > 1024 * 1024) malformed();
  });
  process.stdin.on("error", malformed);
  process.stdin.on("end", () => {
    try {
      finish(evaluateRuntimeInput(JSON.parse(text), process.env, runtime));
    } catch {
      malformed();
    }
  });
}

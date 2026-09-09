import path from "node:path";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { NodeProcessRunner } from "../src/process.js";

const runner = new NodeProcessRunner();
const root = path.resolve("../..");

describe.each(["claude", "copilot"] as const)(
  "%s managed hook subprocess",
  (runtime) => {
    async function hook(
      input: unknown,
      role: string | undefined = "builder",
      environment: Record<string, string> = {},
    ) {
      const result = await runner.run({
        command: process.execPath,
        args: [path.join(root, "integrations", runtime, "hook.mjs")],
        input: typeof input === "string" ? input : JSON.stringify(input),
        env:
          role === undefined
            ? {}
            : { ...environment, AGENT_PIPELINE_ROLE: role },
        timeoutMs: 10_000,
      });
      expect(result.exitCode).toBe(0);
      const output = JSON.parse(result.stdout) as Record<string, unknown>;
      return runtime === "claude" && output.hookSpecificOutput !== undefined
        ? output.hookSpecificOutput
        : output;
    }

    it("allows deterministic role commands without an agent_type", async () => {
      const input =
        runtime === "copilot"
          ? {
              toolName: "bash",
              toolArgs: JSON.stringify({
                command: "agent-pipeline claim status --issue 42",
              }),
            }
          : {
              hook_event_name: "PreToolUse",
              tool_name: "Bash",
              tool_input: { command: "agent-pipeline claim status --issue 42" },
            };
      const output = await hook(input);
      if (runtime === "copilot") expect(output).toEqual({});
      else expect(output).toMatchObject({ permissionDecision: "allow" });
    });

    it.each([
      "{",
      [],
      { toolName: "bash", toolArgs: "{" },
      {
        toolName: "bash",
        tool_name: "Bash",
        toolArgs: { command: "agent-pipeline claim status --issue 42" },
      },
      { toolName: "bash", toolArgs: { command: "git status" } },
      { toolName: "bash", toolArgs: { command: "gh pr merge 42" } },
      {
        toolName: "bash",
        toolArgs: { command: "agent-pipeline ship enqueue --pr 42" },
      },
      { toolName: "unknown", toolArgs: {} },
      {
        toolName: "multi_tool_use.parallel",
        toolArgs: {
          tool_uses: [
            {
              recipient_name: "functions.bash",
              parameters: { command: "gh pr merge 42" },
            },
          ],
        },
      },
    ])("denies malformed, forbidden and nested calls: %j", async (input) => {
      expect(await hook(input)).toMatchObject({ permissionDecision: "deny" });
    });

    it("does not let the event choose a different credential role", async () => {
      expect(
        await hook({
          hook_event_name: "PreToolUse",
          agent_type: "agent-pipeline:shipper",
          tool_name: "Bash",
          tool_input: { command: "agent-pipeline ship enqueue --pr 42" },
        }),
      ).toMatchObject({ permissionDecision: "deny" });
    });

    it("does not affect nonmanaged sessions", async () => {
      const result = await runner.run({
        command: process.execPath,
        args: [path.join(root, "integrations", runtime, "hook.mjs")],
        input: "{",
        env: {},
        timeoutMs: 3_000,
      });
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({});
    });

    it("does not trust event-supplied role metadata in a nonmanaged session", async () => {
      const result = await runner.run({
        command: process.execPath,
        args: [path.join(root, "integrations", runtime, "hook.mjs")],
        input: JSON.stringify({
          agent_type: "agent-pipeline:builder",
          toolName: "bash",
          toolArgs: { command: "gh pr merge 42" },
        }),
        env: {},
        timeoutMs: 3_000,
      });
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({});
    });

    it.each(["camel", "pascal"])(
      "evaluates %s patch edits through the shared scoped policy",
      async (format) => {
        const args = {
          patch:
            "*** Begin Patch\n*** Add File: src/fixture.ts\n+export {};\n*** End Patch\n",
        };
        const input =
          format === "camel"
            ? { toolName: "apply_patch", toolArgs: args }
            : {
                hook_event_name: "PreToolUse",
                tool_name: "Edit",
                tool_input: args,
              };
        expect(
          await hook(input, "builder", { AGENT_PIPELINE_WORKTREE: root }),
        ).toMatchObject({ permissionDecision: "allow" });
        expect(
          await hook(input, "reviewer", { AGENT_PIPELINE_WORKTREE: root }),
        ).toMatchObject({ permissionDecision: "deny" });
      },
    );

    it.each([
      ["incomplete", "{"],
      ["oversized", "x".repeat(1024 * 1024 + 1)],
    ])(
      "denies %s input without waiting for the native hook timeout",
      async (_name, input) => {
        const output = await new Promise<string>((resolve, reject) => {
          const child = spawn(
            process.execPath,
            [path.join(root, "integrations", runtime, "hook.mjs")],
            {
              env: { AGENT_PIPELINE_ROLE: "builder" },
              stdio: ["pipe", "pipe", "pipe"],
              shell: false,
            },
          );
          let text = "";
          const timeout = setTimeout(() => {
            child.kill("SIGKILL");
            reject(new Error("Managed hook did not bound incomplete input"));
          }, 4_500);
          child.stdout.on("data", (chunk: Buffer) => {
            text += chunk.toString("utf8");
          });
          child.stdin.on("error", (error: NodeJS.ErrnoException) => {
            if (
              error.code !== "EPIPE" &&
              error.code !== "ERR_STREAM_DESTROYED"
            ) {
              clearTimeout(timeout);
              child.kill("SIGTERM");
              reject(error);
            }
          });
          child.on("error", (error) => {
            clearTimeout(timeout);
            reject(error);
          });
          child.on("close", (code) => {
            clearTimeout(timeout);
            if (code === 0) resolve(text);
            else reject(new Error("Managed hook exited unexpectedly"));
          });
          child.stdin.write(input);
        });
        const parsed = JSON.parse(output) as Record<string, unknown>;
        const decision =
          runtime === "claude" ? parsed.hookSpecificOutput : parsed;
        expect(decision).toMatchObject({ permissionDecision: "deny" });
      },
    );
  },
);

describe("official Copilot tool normalization", () => {
  it("accepts the observed free-form apply_patch payload", async () => {
    const patch =
      "*** Begin Patch\n*** Add File: src/fixture.ts\n+export {};\n*** End Patch\n";
    const result = await runner.run({
      command: process.execPath,
      args: [path.join(root, "integrations/copilot/hook.mjs")],
      input: JSON.stringify({
        toolName: "apply_patch",
        toolArgs: patch,
      }),
      env: {
        AGENT_PIPELINE_ROLE: "builder",
        AGENT_PIPELINE_WORKTREE: root,
      },
      timeoutMs: 3_000,
    });
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      permissionDecision: "allow",
    });
  });

  it("keeps free-form apply_patch payloads denied for non-builders", async () => {
    const patch =
      "*** Begin Patch\n*** Add File: src/fixture.ts\n+export {};\n*** End Patch\n";
    const result = await runner.run({
      command: process.execPath,
      args: [path.join(root, "integrations/copilot/hook.mjs")],
      input: JSON.stringify({
        toolName: "apply_patch",
        toolArgs: patch,
      }),
      env: {
        AGENT_PIPELINE_ROLE: "reviewer",
        AGENT_PIPELINE_WORKTREE: root,
      },
      timeoutMs: 3_000,
    });
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      permissionDecision: "deny",
    });
    expect(result.stdout).not.toContain("export {}");
  });

  it.each([
    [
      "powershell",
      { command: "agent-pipeline claim status --issue 42" },
      "Bash",
    ],
    ["view", { path: "src/fixture.ts" }, "Read"],
    ["create", { path: "src/fixture.ts", file_text: "text" }, "Write"],
    [
      "edit",
      { path: "src/fixture.ts", old_str: "old", new_str: "new" },
      "Edit",
    ],
    ["apply_patch", { patch: "*** Begin Patch\n*** End Patch\n" }, "Edit"],
    ["task", { prompt: "nested task" }, "Agent"],
  ])(
    "normalizes %s without taking a role from the payload",
    async (toolName, toolArgs, expected) => {
      const module = pathToFileURL(
        path.join(root, "integrations/copilot/normalize.mjs"),
      ).href;
      const result = await runner.run({
        command: process.execPath,
        args: [
          "--input-type=module",
          "-e",
          `import {readFileSync} from 'node:fs';
import {normalizeToolInput} from ${JSON.stringify(module)};
console.log(JSON.stringify(normalizeToolInput(JSON.parse(readFileSync(0,'utf8')))));`,
        ],
        input: JSON.stringify({
          toolName,
          toolArgs,
          agent_type: "agent-pipeline:shipper",
        }),
        env: { AGENT_PIPELINE_ROLE: "builder" },
        timeoutMs: 3_000,
      });
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({
        tool_name: expected,
        agent_type: "agent-pipeline:builder",
      });
    },
  );
});

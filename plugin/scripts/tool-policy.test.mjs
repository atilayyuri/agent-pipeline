import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const root = fileURLToPath(new URL("../../", import.meta.url));
const hooks = {
  copilot: path.join(root, "integrations/copilot/hook.mjs"),
  claude: path.join(root, "integrations/claude/hook.mjs"),
};

async function fixture(run) {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "pipeline-tool-policy-"),
  );
  try {
    const worktree = path.join(directory, "worktree");
    const review = path.join(directory, "review");
    const reading = path.join(directory, "stage", "reading");
    await mkdir(worktree);
    await mkdir(review);
    await mkdir(reading, { recursive: true });
    await writeFile(path.join(worktree, "source.ts"), "old\n");
    await writeFile(path.join(review, "review.patch"), "immutable patch\n");
    await writeFile(path.join(reading, "0-0.txt"), "required rules\n");
    await writeFile(
      path.join(directory, "stage", "runtime-output.json"),
      "private\n",
    );
    await symlink(review, path.join(reading, "escape"));
    await symlink(review, path.join(worktree, "escape"));
    await run({ directory, worktree, review, reading });
  } finally {
    await rm(directory, { recursive: true });
  }
}

function call(runtime, f, role, name, args) {
  const input =
    runtime === "copilot"
      ? {
          toolName: name,
          toolArgs: args,
          cwd: "/untrusted-cwd",
          agent_type: "agent-pipeline:builder",
        }
      : {
          hook_event_name: "PreToolUse",
          tool_name: name,
          tool_input: args,
          cwd: "/untrusted-cwd",
        };
  const result = spawnSync(process.execPath, [hooks[runtime]], {
    encoding: "utf8",
    input: JSON.stringify(input),
    env: {
      PATH: process.env.PATH,
      AGENT_PIPELINE_ROLE: role,
      AGENT_PIPELINE_ISSUE: "7",
      AGENT_PIPELINE_WORKTREE: f.worktree,
      AGENT_PIPELINE_BUNDLE_ROOT: root,
      AGENT_PIPELINE_REVIEW_DIRECTORY: f.review,
      AGENT_PIPELINE_READING_DIRECTORY: f.reading,
      AGENT_PIPELINE_REVIEW_DIFF: path.join(f.review, "review.patch"),
    },
  });
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  return runtime === "copilot" ? output : output.hookSpecificOutput;
}

for (const runtime of ["claude", "copilot"]) {
  test(`${runtime}: required reading is readable but grants no stage or mutation access`, async () => {
    await fixture(async (f) => {
      for (const role of ["builder", "reviewer"]) {
        assert.equal(
          call(runtime, f, role, "Read", {
            file_path: path.join(f.reading, "0-0.txt"),
          }).permissionDecision,
          "allow",
        );
        assert.equal(
          call(runtime, f, role, "Read", {
            file_path: path.join(f.directory, "stage", "runtime-output.json"),
          }).permissionDecision,
          "deny",
        );
        assert.equal(
          call(runtime, f, role, "Read", {
            file_path: path.join(f.reading, "escape", "review.patch"),
          }).permissionDecision,
          "deny",
        );
        assert.equal(
          call(runtime, f, role, "Write", {
            file_path: path.join(f.reading, "0-0.txt"),
            content: "changed",
          }).permissionDecision,
          "deny",
        );
      }
    });
  });
  test(`${runtime}: managed builder can edit only its source worktree`, async () => {
    await fixture(async (f) => {
      const allowed = call(runtime, f, "builder", "Edit", {
        file_path: path.join(f.worktree, "source.ts"),
        old_string: "old",
        new_string: "new",
      });
      assert.equal(
        allowed.permissionDecision,
        "allow",
        allowed.permissionDecisionReason,
      );
      for (const file of [
        path.join(f.directory, "outside.ts"),
        path.join(f.worktree, ".git/config"),
        path.join(f.worktree, ".decisions/0010.md"),
        path.join(f.worktree, ".github/hooks/new.json"),
        path.join(f.worktree, ".github/copilot/settings.json"),
        path.join(f.worktree, "escape/review.patch"),
      ]) {
        assert.equal(
          call(runtime, f, "builder", "Write", {
            file_path: file,
            content: "unsafe",
          }).permissionDecision,
          "deny",
          file,
        );
      }
    });
  });

  test(`${runtime}: reviewers read prepared evidence but cannot edit or escape`, async () => {
    await fixture(async (f) => {
      assert.equal(
        call(runtime, f, "reviewer", "Read", {
          file_path: path.join(f.review, "review.patch"),
        }).permissionDecision,
        "allow",
      );
      assert.equal(
        call(runtime, f, "reviewer", "Write", {
          file_path: path.join(f.worktree, "source.ts"),
          content: "unsafe",
        }).permissionDecision,
        "deny",
      );
      assert.equal(
        call(runtime, f, "reviewer", "Read", { file_path: "/etc/passwd" })
          .permissionDecision,
        "deny",
      );
      assert.equal(
        call(runtime, f, "planner", "Write", {
          file_path: path.join(f.worktree, "plan.json"),
          content: "{}",
        }).permissionDecision,
        "deny",
      );
    });
  });

  test(`${runtime}: patch moves, wrappers, and detached commands fail closed`, async () => {
    await fixture(async (f) => {
      for (const [name, args] of [
        [
          "ApplyPatch",
          {
            input:
              "*** Begin Patch\n*** Update File: source.ts\n*** Move to: ../outside.ts\n@@\n-old\n+new\n*** End Patch",
          },
        ],
        ["Agent", { prompt: "spawn a reviewer" }],
        [
          "Read",
          {
            file_path: path.join(f.worktree, "source.ts"),
            path: "/etc/passwd",
          },
        ],
        ["Grep", { pattern: "token", paths: [f.worktree], path: "/etc" }],
        [
          "Bash",
          {
            command:
              "agent-pipeline verify commands --issue 7 --output /outside.json",
          },
        ],
        [
          "Bash",
          {
            command:
              "agent-pipeline handoff seal --issue 7 --asserted-file /outside.md",
          },
        ],
        [
          "Bash",
          {
            command: "agent-pipeline verify commands --issue 7",
            run_in_background: true,
          },
        ],
        [
          "Bash",
          { command: "agent-pipeline triage apply --issue 8 --state parked" },
        ],
        ["Bash", { command: "git diff --no-index /etc/passwd source.ts" }],
        [
          "Grep",
          { pattern: "token", path: f.worktree, command: "arbitrary wrapper" },
        ],
      ]) {
        assert.equal(
          call(runtime, f, "builder", name, args).permissionDecision,
          "deny",
          name,
        );
      }
      assert.equal(
        call(runtime, f, "builder", "ApplyPatch", {
          input:
            "*** Begin Patch\n*** Update File: source.ts\n@@\n-old\n+new\n*** End Patch",
        }).permissionDecision,
        "allow",
      );
    });
  });
}

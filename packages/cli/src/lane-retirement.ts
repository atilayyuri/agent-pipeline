import { lstat, readFile, realpath, unlink } from "node:fs/promises";
import path from "node:path";
import { OutcomeError } from "./outcome.js";
import type { ProcessRunner } from "./process.js";

export type LaneRetirement =
  | { state: "retired"; issue: number; branch: string; worktree: string }
  | { state: "not-needed"; issue: number; reason: string }
  | { state: "refused"; issue: number; reason: string };

interface LaneMetadata {
  version: 1;
  repository: string;
  issue: number;
  nonce: string;
  branch: string;
  worktree: string;
  baseSha: string;
  mode?: "build" | "read-only";
}

function missing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isLaneMetadata(
  value: unknown,
  repository: string,
  issue: number,
  worktree: string,
): value is LaneMetadata {
  return (
    object(value) &&
    value.version === 1 &&
    value.repository === repository &&
    value.issue === issue &&
    value.worktree === worktree &&
    typeof value.nonce === "string" &&
    /^[0-9a-f-]{36}$/i.test(value.nonce) &&
    value.branch ===
      `agent-pipeline/issue-${issue}-${value.nonce.slice(0, 8)}` &&
    (value.mode === undefined || value.mode === "build") &&
    typeof value.baseSha === "string" &&
    /^[0-9a-f]{40}$/i.test(value.baseSha)
  );
}

async function git(
  runner: ProcessRunner,
  cwd: string,
  args: readonly string[],
): Promise<string> {
  const result = await runner.run({
    command: "git",
    args,
    cwd,
    inheritEnv: ["PATH", "HOME", "LANG", "LC_ALL", "GIT_CONFIG_GLOBAL"],
    timeoutMs: 30_000,
  });
  if (result.timedOut || result.exitCode !== 0) {
    throw new OutcomeError("GIT_FAILURE", "Managed lane retirement failed", {
      args,
      exitCode: result.exitCode,
      timedOut: result.timedOut,
      stderrTail: result.stderr.slice(-2_048),
    });
  }
  return result.stdout.trim();
}

async function metadataAt(
  file: string,
  repository: string,
  issue: number,
  worktree: string,
): Promise<LaneMetadata | undefined> {
  let info;
  try {
    info = await lstat(file);
  } catch (error) {
    if (missing(error)) return undefined;
    throw error;
  }
  if (!info.isFile() || info.isSymbolicLink()) {
    throw new OutcomeError(
      "CONFLICT",
      "Managed lane metadata is not a regular file",
    );
  }
  let value: unknown;
  try {
    value = JSON.parse(await readFile(file, "utf8")) as unknown;
  } catch {
    throw new OutcomeError(
      "MALFORMED",
      "Managed lane metadata is unreadable; retire it by hand",
    );
  }
  if (!isLaneMetadata(value, repository, issue, worktree)) {
    throw new OutcomeError(
      "CONFLICT",
      "Managed lane metadata does not match the merged issue",
    );
  }
  return value;
}

export async function retireMergedLane(input: {
  runner: ProcessRunner;
  cwd: string;
  repository: string;
  issue: number;
  headSha: string;
}): Promise<LaneRetirement> {
  const commonDirectory = await git(input.runner, input.cwd, [
    "rev-parse",
    "--path-format=absolute",
    "--git-common-dir",
  ]);
  const directory = path.join(commonDirectory, "agent-pipeline");
  const worktree = path.join(directory, "worktrees", `issue-${input.issue}`);
  const record = path.join(directory, "lanes", `${input.issue}.json`);
  const metadata = await metadataAt(
    record,
    input.repository,
    input.issue,
    worktree,
  );
  if (metadata === undefined) {
    return {
      state: "not-needed",
      issue: input.issue,
      reason: "No managed lane record exists for the merged issue",
    };
  }
  try {
    if ((await realpath(worktree)) !== worktree) {
      return {
        state: "refused",
        issue: input.issue,
        reason: "Managed lane worktree is linked outside its owned path",
      };
    }
  } catch (error) {
    if (missing(error)) {
      return {
        state: "refused",
        issue: input.issue,
        reason: "Managed lane worktree is missing",
      };
    }
    throw error;
  }
  const dirty = await git(input.runner, worktree, [
    "status",
    "--porcelain=v1",
    "--untracked-files=all",
  ]);
  if (dirty !== "") {
    return {
      state: "refused",
      issue: input.issue,
      reason: "Managed lane worktree has uncommitted or untracked changes",
    };
  }
  const [branch, head] = await Promise.all([
    git(input.runner, worktree, ["branch", "--show-current"]),
    git(input.runner, worktree, ["rev-parse", "HEAD"]),
  ]);
  if (branch !== metadata.branch) {
    return {
      state: "refused",
      issue: input.issue,
      reason: "Managed lane worktree is not on its recorded branch",
    };
  }
  if (head !== input.headSha) {
    return {
      state: "refused",
      issue: input.issue,
      reason: "Managed lane HEAD does not match the merged pull request head",
    };
  }
  const current = await metadataAt(
    record,
    input.repository,
    input.issue,
    worktree,
  );
  if (
    current === undefined ||
    current.nonce !== metadata.nonce ||
    current.branch !== metadata.branch
  ) {
    throw new OutcomeError(
      "CONFLICT",
      "Managed lane metadata changed during retirement",
    );
  }
  await git(input.runner, input.cwd, ["worktree", "remove", "--", worktree]);
  try {
    await git(input.runner, input.cwd, ["branch", "-D", "--", metadata.branch]);
  } catch (error) {
    if (error instanceof OutcomeError && error.outcome.code === "GIT_FAILURE") {
      throw new OutcomeError(
        "GIT_FAILURE",
        "Managed lane was partially retired: its worktree was removed but its local branch and record remain; retire it by hand",
        error.outcome.data,
      );
    }
    throw error;
  }
  try {
    await unlink(record);
  } catch (error) {
    throw new OutcomeError(
      "GIT_FAILURE",
      "Managed lane was partially retired: its worktree and local branch were removed but its record remains; retire it by hand",
      { error: error instanceof Error ? error.message : String(error) },
    );
  }
  return {
    state: "retired",
    issue: input.issue,
    branch: metadata.branch,
    worktree,
  };
}

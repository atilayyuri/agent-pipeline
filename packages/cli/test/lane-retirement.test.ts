import { execFileSync } from "node:child_process";
import {
  access,
  mkdtemp,
  mkdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { retireMergedLane } from "../src/lane-retirement.js";
import { NodeProcessRunner, type ProcessRunner } from "../src/process.js";

const directories: string[] = [];
const repository = "owner/repo";
const nonce = "11111111-1111-4111-8111-111111111111";

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) =>
      rm(directory, {
        recursive: true,
        force: true,
      }),
    ),
  );
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

async function lane(issue = 9, value = nonce) {
  const root = await realpath(
    await mkdtemp(path.join(tmpdir(), "lane-retirement-")),
  );
  directories.push(root);
  git(root, "init", "--quiet", "--initial-branch=main");
  git(root, "config", "user.name", "Test");
  git(root, "config", "user.email", "test@example.invalid");
  await writeFile(path.join(root, "tracked.txt"), "base\n");
  git(root, "add", "tracked.txt");
  git(root, "commit", "--quiet", "-m", "base");
  const headSha = git(root, "rev-parse", "HEAD");
  const common = git(
    root,
    "rev-parse",
    "--path-format=absolute",
    "--git-common-dir",
  );
  const directory = path.join(common, "agent-pipeline");
  const worktree = path.join(directory, "worktrees", `issue-${issue}`);
  const branch = `agent-pipeline/issue-${issue}-${value.slice(0, 8)}`;
  await mkdir(path.join(directory, "lanes"), { recursive: true });
  await mkdir(path.dirname(worktree), { recursive: true });
  git(root, "worktree", "add", "--quiet", "-b", branch, worktree, headSha);
  await writeFile(
    path.join(directory, "lanes", `${issue}.json`),
    JSON.stringify({
      version: 1,
      repository,
      issue,
      nonce: value,
      branch,
      worktree,
      baseSha: headSha,
      mode: "build",
    }),
  );
  return { root, directory, worktree, branch, headSha };
}

async function retire(
  fixture: Awaited<ReturnType<typeof lane>>,
  runner: ProcessRunner = new NodeProcessRunner(),
) {
  return await retireMergedLane({
    runner,
    cwd: fixture.root,
    repository,
    issue: 9,
    headSha: fixture.headSha,
  });
}

async function siblingLane(fixture: Awaited<ReturnType<typeof lane>>) {
  const issue = 10;
  const value = "22222222-2222-4222-8222-222222222222";
  const worktree = path.join(fixture.directory, "worktrees", `issue-${issue}`);
  const branch = `agent-pipeline/issue-${issue}-${value.slice(0, 8)}`;
  git(
    fixture.root,
    "worktree",
    "add",
    "--quiet",
    "-b",
    branch,
    worktree,
    fixture.headSha,
  );
  await writeFile(
    path.join(fixture.directory, "lanes", `${issue}.json`),
    JSON.stringify({
      version: 1,
      repository,
      issue,
      nonce: value,
      branch,
      worktree,
      baseSha: fixture.headSha,
      mode: "build",
    }),
  );
  return { worktree, branch };
}

describe("managed lane retirement", () => {
  it("removes only the confirmed merged lane worktree, branch and record", async () => {
    const fixture = await lane();
    const sibling = await siblingLane(fixture);

    await expect(retire(fixture)).resolves.toMatchObject({
      state: "retired",
      issue: 9,
      branch: fixture.branch,
      worktree: fixture.worktree,
    });
    expect(() =>
      git(fixture.root, "worktree", "list", "--porcelain"),
    ).not.toThrow();
    expect(() =>
      git(fixture.root, "rev-parse", "--verify", fixture.branch),
    ).toThrow();
    await expect(
      access(path.join(fixture.directory, "lanes", "9.json")),
    ).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expect(access(sibling.worktree)).resolves.toBeUndefined();
    await expect(
      access(path.join(fixture.directory, "lanes", "10.json")),
    ).resolves.toBeUndefined();
  });

  it("refuses a dirty lane without removing any managed state", async () => {
    const fixture = await lane();
    await writeFile(path.join(fixture.worktree, "untracked.txt"), "keep\n");

    await expect(retire(fixture)).resolves.toMatchObject({
      state: "refused",
      reason: "Managed lane worktree has uncommitted or untracked changes",
    });
    await expect(access(fixture.worktree)).resolves.toBeUndefined();
    expect(git(fixture.root, "rev-parse", "--verify", fixture.branch)).toMatch(
      /^[0-9a-f]{40}$/,
    );
  });

  it("refuses a lane whose HEAD is not the merged pull request head", async () => {
    const fixture = await lane();
    await writeFile(path.join(fixture.worktree, "tracked.txt"), "different\n");
    git(fixture.worktree, "add", "tracked.txt");
    git(fixture.worktree, "commit", "--quiet", "-m", "unpushed work");

    await expect(retire(fixture)).resolves.toMatchObject({
      state: "refused",
      reason: "Managed lane HEAD does not match the merged pull request head",
    });
    await expect(
      access(path.join(fixture.directory, "lanes", "9.json")),
    ).resolves.toBeUndefined();
  });

  it("does not remove a lane when its record changes before retirement", async () => {
    const fixture = await lane();
    const record = path.join(fixture.directory, "lanes", "9.json");
    const runner: ProcessRunner = {
      run: async (request) => {
        const response = await new NodeProcessRunner().run(request);
        if (
          request.command === "git" &&
          request.args?.join(" ") === "rev-parse HEAD"
        ) {
          const changedNonce = "33333333-3333-4333-8333-333333333333";
          await writeFile(
            record,
            JSON.stringify({
              version: 1,
              repository,
              issue: 9,
              nonce: changedNonce,
              branch: `agent-pipeline/issue-9-${changedNonce.slice(0, 8)}`,
              worktree: fixture.worktree,
              baseSha: fixture.headSha,
              mode: "build",
            }),
          );
        }
        return response;
      },
    };

    await expect(retire(fixture, runner)).rejects.toMatchObject({
      outcome: {
        code: "CONFLICT",
        message: "Managed lane metadata changed during retirement",
      },
    });
    await expect(access(fixture.worktree)).resolves.toBeUndefined();
    expect(git(fixture.root, "rev-parse", "--verify", fixture.branch)).toMatch(
      /^[0-9a-f]{40}$/,
    );
  });
});

import { readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GitAdapter, normalizeRangeDiff } from "../src/git.js";
import { NodeProcessRunner } from "../src/process.js";
import { cleanup, workspace } from "./helpers.js";

const directories: string[] = [];
const runner = new NodeProcessRunner();

async function git(cwd: string, args: string[]): Promise<string> {
  const response = await runner.run({ command: "git", args, cwd });
  if (response.exitCode !== 0) throw new Error(response.stderr);
  return response.stdout.trim();
}

const lines = (count: number, changed: Record<number, string> = {}) =>
  Array.from(
    { length: count },
    (_, index) => changed[index + 1] ?? `line ${index + 1}`,
  ).join("\n") + "\n";

async function rangeRepository(): Promise<{
  root: string;
  adapter: GitAdapter;
  commit: (
    files: Record<string, string | Buffer>,
    message: string,
  ) => Promise<string>;
}> {
  const root = await workspace("git-range");
  directories.push(root);
  await git(root, ["init", "--quiet", "--initial-branch=main"]);
  await git(root, ["config", "user.email", "test@example.invalid"]);
  await git(root, ["config", "user.name", "Test"]);
  await git(root, ["config", "commit.gpgsign", "false"]);
  const commit = async (
    files: Record<string, string | Buffer>,
    message: string,
  ): Promise<string> => {
    for (const [name, content] of Object.entries(files)) {
      await writeFile(path.join(root, name), content);
      await git(root, ["add", "--", name]);
    }
    await git(root, ["commit", "--quiet", "--allow-empty", "-m", message]);
    return await git(root, ["rev-parse", "HEAD"]);
  };
  await commit({ "a.txt": lines(30), "b.txt": "unrelated\n" }, "initial");
  return { root, adapter: new GitAdapter(runner, root), commit };
}

afterEach(async () => {
  await Promise.all(directories.splice(0).map(cleanup));
});

describe("Git adapter integration", () => {
  it("detects staged work even when unstaged edits restore HEAD, and ignores untracked files", async () => {
    const { root, adapter } = await rangeRepository();
    await writeFile(path.join(root, "untracked.txt"), "not in the pack\n");
    expect(await adapter.trackedDirtyPaths()).toEqual([]);
    await writeFile(path.join(root, "a.txt"), "staged work\n");
    await git(root, ["add", "a.txt"]);
    await writeFile(path.join(root, "a.txt"), lines(30));
    await git(root, ["mv", "b.txt", "renamed.txt"]);
    await writeFile(path.join(root, "new.txt"), "new staged work\n");
    await git(root, ["add", "new.txt"]);
    expect(await adapter.trackedDirtyPaths()).toEqual([
      "a.txt",
      "b.txt",
      "new.txt",
      "renamed.txt",
    ]);
  });

  it("proves remote reachability for published tips and ancestors, but not an unpushed commit", async () => {
    const { root, commit } = await rangeRepository();
    const remote = await workspace("git-publication-remote");
    directories.push(remote);
    await git(remote, [
      "init",
      "--bare",
      "--quiet",
      "--initial-branch=unpublished",
    ]);
    const adapter = new GitAdapter(
      {
        run: (request) =>
          runner.run({
            ...request,
            args: (request.args ?? []).map((arg) =>
              arg === "https://github.com/owner/repo.git" ? remote : arg,
            ),
          }),
      },
      root,
    );
    const base = await adapter.headSha();
    expect(await adapter.isCommitOnRemote("owner/repo", base)).toBe(false);
    await git(root, ["push", "--quiet", remote, "HEAD:refs/heads/main"]);
    expect(await adapter.isCommitOnRemote("owner/repo", base)).toBe(true);
    const local = await commit({ "a.txt": "local work\n" }, "unpushed");
    expect(await adapter.isCommitOnRemote("owner/repo", local)).toBe(false);
    await git(root, ["push", "--quiet", remote, "HEAD:refs/heads/feature"]);
    expect(await adapter.isCommitOnRemote("owner/repo", local)).toBe(true);
    await git(root, ["push", "--quiet", remote, ":refs/heads/main"]);
    expect(await adapter.isCommitOnRemote("owner/repo", base)).toBe(true);
    await git(root, ["tag", "-a", "release", "-m", "published tag"]);
    await git(root, ["push", "--quiet", remote, "refs/tags/release"]);
    await git(root, ["push", "--quiet", remote, ":refs/heads/feature"]);
    expect(await adapter.isCommitOnRemote("owner/repo", local)).toBe(true);
    expect(await adapter.isCommitOnRemote("owner/repo", base)).toBe(true);
    await git(root, ["push", "--quiet", remote, ":refs/tags/release"]);
    expect(await adapter.isCommitOnRemote("owner/repo", local)).toBe(false);
  });

  it("synchronizes staged, unstaged, deleted, binary and untracked work without using the shared stash", async () => {
    const { root, adapter, commit } = await rangeRepository();
    const before = await git(root, ["rev-parse", "HEAD"]);
    await git(root, ["switch", "--quiet", "-c", "feature"]);
    await git(root, ["switch", "--quiet", "main"]);
    const base = await commit(
      { "a.txt": lines(30, { 2: "trusted line 2" }) },
      "trusted base",
    );
    await git(root, ["switch", "--quiet", "feature"]);
    await writeFile(
      path.join(root, "a.txt"),
      lines(30, { 25: "staged line 25" }),
    );
    await git(root, ["add", "a.txt"]);
    await writeFile(
      path.join(root, "a.txt"),
      lines(30, { 25: "unstaged line 25" }),
    );
    await rm(path.join(root, "b.txt"));
    await writeFile(path.join(root, "new.bin"), Buffer.from([0, 255, 1, 0, 4]));
    const expected = {
      sha: before,
      branch: "feature",
      issue: { number: 9 },
      laneNonce: "must-not-override-the-owned-scope",
    };
    const result = await adapter.synchronizeTrustedBase(
      base,
      expected,
      { login: "builder", id: 12345 },
      { issue: 9, laneNonce: "11111111-1111-4111-8111-111111111111" },
    );
    expect(result).toMatchObject({
      idempotent: false,
      indexRestored: true,
      preservedPaths: ["a.txt", "b.txt", "new.bin"],
    });
    expect(await readFile(path.join(root, "a.txt"), "utf8")).toBe(
      lines(30, { 2: "trusted line 2", 25: "unstaged line 25" }),
    );
    expect(await git(root, ["show", ":a.txt"])).toBe(
      lines(30, { 2: "trusted line 2", 25: "staged line 25" }).trim(),
    );
    expect(await readFile(path.join(root, "new.bin"))).toEqual(
      Buffer.from([0, 255, 1, 0, 4]),
    );
    expect(
      await git(root, ["ls-files", "--others", "--exclude-standard"]),
    ).toBe("new.bin");
    expect(await adapter.dirtyPaths()).toEqual(["a.txt", "b.txt", "new.bin"]);
    expect(await adapter.isAncestor(base, result.sha)).toBe(true);
    expect(await git(root, ["show", `${result.sha}:a.txt`])).toBe(
      lines(30, { 2: "trusted line 2" }).trim(),
    );
    expect(await git(root, ["stash", "list"])).toBe("");
    expect(await adapter.hasSyncWork()).toBe(false);
  });

  it("retains colliding untracked work and rejects foreign-lane or out-of-scope conflict continuation", async () => {
    const { root, adapter, commit } = await rangeRepository();
    const before = await git(root, ["rev-parse", "HEAD"]);
    await git(root, ["switch", "--quiet", "-c", "feature"]);
    await git(root, ["switch", "--quiet", "main"]);
    const base = await commit(
      { "new.txt": "trusted file\n" },
      "trusted addition",
    );
    await git(root, ["switch", "--quiet", "feature"]);
    await writeFile(path.join(root, "new.txt"), "builder file\n");
    const scope = {
      issue: 9,
      laneNonce: "11111111-1111-4111-8111-111111111111",
    };
    const actor = { login: "builder", id: 12345 };
    await expect(
      adapter.synchronizeTrustedBase(
        base,
        { sha: before, branch: "feature" },
        actor,
        scope,
      ),
    ).rejects.toMatchObject({
      outcome: {
        code: "BLOCKED",
        data: {
          syncWork: true,
          kept: true,
          restored: false,
          conflicts: ["new.txt"],
        },
      },
    });
    const sha = await adapter.headSha();
    expect(await adapter.isAncestor(base, sha)).toBe(true);
    expect(await readFile(path.join(root, "new.txt"), "utf8")).toContain(
      "<<<<<<<",
    );
    await expect(
      adapter.continueSyncWork(base, { sha, branch: "feature" }, actor, {
        ...scope,
        issue: 10,
      }),
    ).rejects.toMatchObject({ outcome: { code: "STALE" } });
    await expect(
      adapter.continueSyncWork(base, { sha, branch: "feature" }, actor, scope),
    ).rejects.toMatchObject({
      outcome: {
        code: "BLOCKED",
        message: "Conflict markers remain in the conflicted paths",
      },
    });
    await writeFile(path.join(root, "new.txt"), "trusted file\nbuilder file\n");
    await writeFile(path.join(root, "outside.txt"), "not a resolution\n");
    await expect(
      adapter.continueSyncWork(base, { sha, branch: "feature" }, actor, scope),
    ).rejects.toMatchObject({
      outcome: { code: "BLOCKED", data: { outside: ["outside.txt"] } },
    });
    await rm(path.join(root, "outside.txt"));
    const completed = await adapter.continueSyncWork(
      base,
      { sha, branch: "feature" },
      actor,
      scope,
    );
    expect(completed).toMatchObject({
      sha,
      resolved: ["new.txt"],
      preservedPaths: ["new.txt"],
    });
    expect(await adapter.headSha()).toBe(sha);
    expect(await adapter.dirtyPaths()).toEqual(["new.txt"]);
    if (!("snapshotRef" in completed))
      throw new Error("Missing preserved builder snapshot");
    expect(await git(root, ["show", `${completed.snapshotRef}:new.txt`])).toBe(
      "builder file",
    );
    expect(await adapter.hasSyncWork()).toBe(false);
  });

  it("restores dirty work after an aborted committed conflict and reapplies it after guarded merge resolution", async () => {
    const { root, adapter, commit } = await rangeRepository();
    await git(root, ["switch", "--quiet", "-c", "feature"]);
    const before = await commit(
      { "a.txt": lines(30, { 25: "committed builder line" }) },
      "builder change",
    );
    await git(root, ["switch", "--quiet", "main"]);
    const base = await commit(
      { "a.txt": lines(30, { 25: "trusted line" }) },
      "trusted change",
    );
    await git(root, ["switch", "--quiet", "feature"]);
    await writeFile(path.join(root, "b.txt"), "retained uncommitted work\n");
    const expected = { sha: before, branch: "feature" };
    const scope = {
      issue: 9,
      laneNonce: "11111111-1111-4111-8111-111111111111",
    };
    const actor = { login: "builder", id: 12345 };
    await expect(
      adapter.synchronizeTrustedBase(base, expected, actor, scope),
    ).rejects.toMatchObject({
      outcome: {
        code: "BLOCKED",
        data: { restored: true, conflicts: ["a.txt"] },
      },
    });
    expect(await adapter.headSha()).toBe(before);
    expect(await readFile(path.join(root, "b.txt"), "utf8")).toBe(
      "retained uncommitted work\n",
    );
    expect(await adapter.hasSyncWork()).toBe(false);
    await expect(
      adapter.synchronizeTrustedBase(base, expected, actor, scope, true),
    ).rejects.toMatchObject({
      outcome: {
        code: "BLOCKED",
        data: {
          restored: false,
          kept: true,
          syncWork: true,
          conflicts: ["a.txt"],
          preservedPaths: ["b.txt"],
        },
      },
    });
    await writeFile(
      path.join(root, "a.txt"),
      lines(30, { 25: "committed builder line and trusted line" }),
    );
    const completed = await adapter.continueSyncWork(
      base,
      expected,
      actor,
      scope,
    );
    expect(await adapter.isAncestor(base, completed.sha)).toBe(true);
    expect(await git(root, ["show", "HEAD:b.txt"])).toBe("unrelated");
    expect(await readFile(path.join(root, "b.txt"), "utf8")).toBe(
      "retained uncommitted work\n",
    );
    expect(await adapter.dirtyPaths()).toEqual(["b.txt"]);
    expect(await adapter.hasSyncWork()).toBe(false);
  });

  it("inspects a real temporary repository and detects dirty state", async () => {
    const root = await workspace("git");
    directories.push(root);
    await git(root, ["init", "--quiet", "--initial-branch=main"]);
    await git(root, ["config", "user.email", "test@example.invalid"]);
    await git(root, ["config", "user.name", "Test"]);
    await writeFile(path.join(root, "README.md"), "one\n");
    await git(root, ["add", "README.md"]);
    await git(root, ["commit", "--quiet", "-m", "initial"]);
    const adapter = new GitAdapter(runner, root);
    expect(await adapter.branch()).toBe("main");
    expect(await adapter.headSha()).toMatch(/^[0-9a-f]{40}$/);
    expect(await adapter.isClean()).toBe(true);
    await writeFile(path.join(root, "README.md"), "two\n");
    expect(await adapter.isClean()).toBe(false);
    await expect(adapter.assertClean()).rejects.toMatchObject({
      outcome: { code: "DIRTY" },
    });
  });

  it("binds a range by content so a rebase that keeps hunk positions keeps its digest", async () => {
    const { root, adapter, commit } = await rangeRepository();
    const base = await git(root, ["rev-parse", "HEAD"]);
    await git(root, ["switch", "--quiet", "-c", "epic"]);
    await commit({ "a.txt": lines(30, { 25: "changed 25" }) }, "child one");
    const head = await commit({ "c.txt": "new file\n" }, "child two");
    const before = await adapter.inspectRange("epic", base, head);
    expect(before.contentDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(before.files).toEqual(["a.txt", "c.txt"]);
    expect(before.changedLines).toBe(3);
    expect(before.commits.map(({ subject }) => subject)).toEqual([
      "child one",
      "child two",
    ]);

    // Moving the base appends lines below the hunk and edits another file,
    // which changes every blob id of a.txt but not where the hunk lands.
    await git(root, ["switch", "--quiet", "main"]);
    const movedBase = await commit(
      { "a.txt": `${lines(30)}bottom 1\nbottom 2\n`, "b.txt": "moved\n" },
      "unrelated base move",
    );
    await git(root, ["switch", "--quiet", "epic"]);
    await git(root, ["rebase", "--quiet", "main"]);
    const rebasedHead = await git(root, ["rev-parse", "HEAD"]);
    expect(rebasedHead).not.toBe(head);
    const rebased = await adapter.inspectRange("epic", movedBase, rebasedHead);
    expect(rebased.contentDigest).toBe(before.contentDigest);

    // User and repository diff configuration cannot change the digest.
    await git(root, ["config", "diff.noprefix", "true"]);
    await git(root, ["config", "diff.algorithm", "patience"]);
    await git(root, ["config", "diff.context", "10"]);
    await git(root, ["config", "core.quotePath", "false"]);
    await writeFile(path.join(root, ".gitattributes"), "*.txt -diff\n");
    expect(await adapter.rangeContentDigest(movedBase, rebasedHead)).toBe(
      before.contentDigest,
    );

    await rm(path.join(root, ".gitattributes"));

    // Lines inserted above the hunk move it, which needs a new review.
    await git(root, ["switch", "--quiet", "main"]);
    const shiftedBase = await commit(
      { "a.txt": `top 1\n${lines(30)}bottom 1\nbottom 2\n` },
      "base move above the hunk",
    );
    await git(root, ["switch", "--quiet", "epic"]);
    await git(root, ["rebase", "--quiet", "main"]);
    const shiftedHead = await git(root, ["rev-parse", "HEAD"]);
    const shifted = await adapter.rangeContentDigest(shiftedBase, shiftedHead);
    expect(shifted).not.toBe(before.contentDigest);

    const amended = await commit(
      { "c.txt": "new file, edited\n" },
      "one line of content changes",
    );
    expect(
      (await adapter.inspectRange("epic", shiftedBase, amended)).contentDigest,
    ).not.toBe(shifted);
  });

  it("tells the same change to identical blocks apart", async () => {
    const { root, adapter, commit } = await rangeRepository();
    const same = "same\n".repeat(20);
    await commit({ "blocks.txt": same }, "identical blocks");
    const base = await git(root, ["rev-parse", "HEAD"]);
    const edit = (line: number) =>
      same
        .split("\n")
        .map((text, index) => (index === line - 1 ? "changed" : text))
        .join("\n");
    await git(root, ["switch", "--quiet", "-c", "first"]);
    const first = await commit({ "blocks.txt": edit(5) }, "edit block one");
    await git(root, ["switch", "--quiet", "-c", "second", base]);
    const second = await commit({ "blocks.txt": edit(15) }, "edit block two");
    expect(await adapter.rangeContentDigest(base, first)).not.toBe(
      await adapter.rangeContentDigest(base, second),
    );
  });

  it("binds binary content by blob id and leaves its line count unknown", async () => {
    const { root, adapter, commit } = await rangeRepository();
    const base = await git(root, ["rev-parse", "HEAD"]);
    await git(root, ["switch", "--quiet", "-c", "first"]);
    const first = await commit(
      { "image.bin": Buffer.from([0, 1, 2, 3, 0, 255]) },
      "binary",
    );
    await git(root, ["switch", "--quiet", "-c", "second", base]);
    const second = await commit(
      { "image.bin": Buffer.from([0, 1, 2, 3, 0, 254]) },
      "other binary",
    );
    const one = await adapter.inspectRange("first", base, first);
    const two = await adapter.inspectRange("second", base, second);
    expect(one.changedLines).toBeUndefined();
    expect(one.files).toEqual(["image.bin"]);
    expect(one.contentDigest).not.toBe(two.contentDigest);
  });

  it("rejects merges, non-ancestor bases, heads off the branch and empty ranges", async () => {
    const { root, adapter, commit } = await rangeRepository();
    const base = await git(root, ["rev-parse", "HEAD"]);
    await git(root, ["switch", "--quiet", "-c", "side"]);
    const side = await commit({ "side.txt": "side\n" }, "side");
    await git(root, ["switch", "--quiet", "-c", "epic", base]);
    const child = await commit({ "c.txt": "child\n" }, "child");
    await git(root, ["merge", "--quiet", "--no-edit", "--no-ff", "side"]);
    const merged = await git(root, ["rev-parse", "HEAD"]);
    await expect(
      adapter.inspectRange("epic", base, merged),
    ).rejects.toMatchObject({ outcome: { code: "BLOCKED" } });
    await expect(
      adapter.validateRange("epic", side, child),
    ).rejects.toMatchObject({ outcome: { code: "INVALID_INPUT" } });
    await expect(
      adapter.validateRange("main", base, child),
    ).rejects.toMatchObject({ outcome: { code: "MOVED" } });
    await expect(
      adapter.validateRange("missing", base, child),
    ).rejects.toMatchObject({ outcome: { code: "NOT_FOUND" } });
    await expect(
      adapter.validateRange("--epic", base, child),
    ).rejects.toMatchObject({ outcome: { code: "INVALID_INPUT" } });
    await expect(
      adapter.validateRange("epic", child, child),
    ).rejects.toMatchObject({ outcome: { code: "INVALID_INPUT" } });
    await expect(
      adapter.validateRange("epic", base, "f".repeat(40)),
    ).rejects.toMatchObject({ outcome: { code: "NOT_FOUND" } });
    const empty = await commit({}, "empty");
    await expect(
      adapter.inspectRange("epic", merged, empty),
    ).rejects.toMatchObject({
      outcome: { code: "BLOCKED", message: "Range has no changed content" },
    });
  });
});

describe("range diff normalization", () => {
  it("drops text blob ids and hunk context labels but keeps positions and binary blob ids", () => {
    const text = [
      "diff --git a/a.txt b/a.txt",
      `index ${"1".repeat(40)}..${"2".repeat(40)} 100644`,
      "--- a/a.txt",
      "+++ b/a.txt",
      "@@ -22,7 +24,7 @@ function context",
      " line",
      "-old",
      "+new",
      "@@ -40 +42 @@",
      "-x",
      "+y",
      "diff --git a/image.bin b/image.bin",
      `index ${"3".repeat(40)}..${"4".repeat(40)} 100644`,
      "Binary files a/image.bin and b/image.bin differ",
      "",
    ].join("\n");
    expect(normalizeRangeDiff(text)).toBe(
      [
        "diff --git a/a.txt b/a.txt",
        "--- a/a.txt",
        "+++ b/a.txt",
        "@@ -22,7 +24,7 @@",
        " line",
        "-old",
        "+new",
        "@@ -40 +42 @@",
        "-x",
        "+y",
        "diff --git a/image.bin b/image.bin",
        `index ${"3".repeat(40)}..${"4".repeat(40)} 100644`,
        "Binary files a/image.bin and b/image.bin differ",
        "",
      ].join("\n"),
    );
    expect(normalizeRangeDiff("")).toBe("");
    expect(() => normalizeRangeDiff("not a diff\n")).toThrow();
    expect(() =>
      normalizeRangeDiff("diff --git a/a b/a\n@@ broken @@\n"),
    ).toThrow();
  });
});

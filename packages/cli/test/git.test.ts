import { describe, expect, it } from "vitest";
import { GitAdapter } from "../src/git.js";
import { FakeProcessRunner } from "../src/process.js";
import { result } from "./helpers.js";

describe("Git authentication purpose", () => {
  it("proves publication from live remote refs, not local tracking refs", async () => {
    const sha = "a".repeat(40);
    const runner = new FakeProcessRunner([result(`${sha}\trefs/heads/main\n`)]);
    expect(
      await new GitAdapter(runner, ".").isCommitOnRemote("owner/repo", sha),
    ).toBe(true);
    expect(runner.requests).toEqual([
      expect.objectContaining({
        githubAuth: true,
        args: [
          "ls-remote",
          "--heads",
          "--tags",
          "https://github.com/owner/repo.git",
        ],
      }),
    ]);
  });

  it.each([0, 1])(
    "checks ancestry of fetched remote heads (ancestry exit %s)",
    async (exitCode) => {
      const sha = "a".repeat(40);
      const tip = "b".repeat(40);
      const runner = new FakeProcessRunner([
        result(`${tip}\trefs/heads/main\n`),
        result(),
        result("commit"),
        result("", exitCode),
      ]);
      expect(
        await new GitAdapter(runner, ".").isCommitOnRemote("owner/repo", sha),
      ).toBe(exitCode === 0);
      expect(runner.requests[1]).toMatchObject({
        githubAuth: true,
        args: [
          "fetch",
          "--no-tags",
          "--no-write-fetch-head",
          "https://github.com/owner/repo.git",
          tip,
        ],
      });
      expect(runner.requests[3]?.args).toEqual([
        "merge-base",
        "--is-ancestor",
        sha,
        tip,
      ]);
    },
  );

  it("checks all distinct remote branch tips", async () => {
    const sha = "a".repeat(40);
    const first = "b".repeat(40);
    const second = "c".repeat(40);
    const runner = new FakeProcessRunner([
      result(
        `${first}\trefs/heads/main\n${first}\trefs/heads/duplicate\n${second}\trefs/heads/feature\n`,
      ),
      result(),
      result("commit"),
      result("", 1),
      result(),
      result("commit"),
      result(),
    ]);
    expect(
      await new GitAdapter(runner, ".").isCommitOnRemote("owner/repo", sha),
    ).toBe(true);
    expect(
      runner.requests.filter((request) => request.args?.[0] === "fetch"),
    ).toHaveLength(2);
  });

  it("uses peeled annotated tags and ignores tags pointing at non-commit objects", async () => {
    const sha = "a".repeat(40);
    const tag = "b".repeat(40);
    const tip = "c".repeat(40);
    const blob = "d".repeat(40);
    const runner = new FakeProcessRunner([
      result(
        `${blob}\trefs/tags/blob\n${tag}\trefs/tags/release\n${tip}\trefs/tags/release^{}\n`,
      ),
      result(),
      result("blob"),
      result(),
      result("commit"),
      result(),
    ]);
    expect(
      await new GitAdapter(runner, ".").isCommitOnRemote("owner/repo", sha),
    ).toBe(true);
    expect(
      runner.requests
        .filter((request) => request.args?.[0] === "fetch")
        .map((request) => request.args?.at(-1)),
    ).toEqual([blob, tip]);
  });

  it("distinguishes no published heads from unreadable or malformed heads", async () => {
    const sha = "a".repeat(40);
    const absent = new FakeProcessRunner([result()]);
    expect(
      await new GitAdapter(absent, ".").isCommitOnRemote("owner/repo", sha),
    ).toBe(false);
    for (const response of [
      { response: result("", 128, "permission denied"), code: "GIT_FAILURE" },
      { response: result("not-a-sha\trefs/heads/main"), code: "MALFORMED" },
      { response: result(`${sha}\trefs/pull/1/head`), code: "MALFORMED" },
      {
        response: result(`${sha}\trefs/heads/main extra`),
        code: "MALFORMED",
      },
    ]) {
      const runner = new FakeProcessRunner([response.response]);
      await expect(
        new GitAdapter(runner, ".").isCommitOnRemote("owner/repo", sha),
      ).rejects.toMatchObject({ outcome: { code: response.code } });
    }
  });

  it("inventories staged and unstaged tracked changes without untracked files", async () => {
    const runner = new FakeProcessRunner([
      result(" unstaged.txt\0renamed.txt\0"),
      result("new.txt\0old.txt\0renamed.txt\0"),
    ]);
    expect(await new GitAdapter(runner, ".").trackedDirtyPaths()).toEqual([
      " unstaged.txt",
      "new.txt",
      "old.txt",
      "renamed.txt",
    ]);
    expect(runner.requests.map((request) => request.args)).toEqual([
      [
        "diff",
        "--name-only",
        "--no-renames",
        "--ignore-submodules=untracked",
        "-z",
      ],
      [
        "diff",
        "--name-only",
        "--no-renames",
        "--ignore-submodules=untracked",
        "-z",
        "--cached",
        "HEAD",
      ],
    ]);
  });

  it("checks a remote branch with authenticated, read-only transport", async () => {
    const runner = new FakeProcessRunner([
      result(),
      result(`${"a".repeat(40)}\trefs/heads/feature\n`),
    ]);
    expect(
      await new GitAdapter(runner, ".").remoteBranchExists(
        "owner/repo",
        "feature",
      ),
    ).toBe(true);
    expect(runner.requests[1]).toMatchObject({
      githubAuth: true,
      args: [
        "ls-remote",
        "--heads",
        "https://github.com/owner/repo.git",
        "refs/heads/feature",
      ],
    });
  });

  it("distinguishes a missing remote branch from a failed remote read", async () => {
    const absent = new FakeProcessRunner([result(), result()]);
    expect(
      await new GitAdapter(absent, ".").remoteBranchExists(
        "owner/repo",
        "feature",
      ),
    ).toBe(false);
    const denied = new FakeProcessRunner([
      result(),
      result("", 128, "permission denied"),
    ]);
    await expect(
      new GitAdapter(denied, ".").remoteBranchExists("owner/repo", "feature"),
    ).rejects.toMatchObject({
      outcome: { code: "GIT_FAILURE" },
    });
  });

  it("rejects malformed or non-exact remote refs", async () => {
    for (const output of [
      "not-a-sha\trefs/heads/feature",
      `${"a".repeat(40)}\trefs/heads/feature/other`,
      `${"a".repeat(40)}\trefs/heads/feature\n${"b".repeat(40)}\trefs/heads/other`,
    ]) {
      const runner = new FakeProcessRunner([result(), result(output)]);
      await expect(
        new GitAdapter(runner, ".").remoteBranchExists("owner/repo", "feature"),
      ).rejects.toMatchObject({
        outcome: { code: "MALFORMED" },
      });
    }
  });

  it("rejects invalid branch refs before contacting the remote", async () => {
    const runner = new FakeProcessRunner([result("", 1, "invalid ref")]);
    await expect(
      new GitAdapter(runner, ".").remoteBranchExists("owner/repo", "feature/*"),
    ).rejects.toMatchObject({
      outcome: { code: "GIT_FAILURE" },
    });
    expect(runner.requests).toHaveLength(1);
  });

  it("inventories tracked, untracked and ignored worktree files for formatter scope checks", async () => {
    const runner = new FakeProcessRunner([
      result(" leading.txt\0src/main.ts\0ignored/cache.txt\0src/main.ts\0"),
    ]);
    expect(await new GitAdapter(runner, ".").worktreePaths()).toEqual([
      " leading.txt",
      "ignored/cache.txt",
      "src/main.ts",
    ]);
    expect(runner.requests[0]).toMatchObject({
      command: "git",
      args: ["ls-files", "--cached", "--others", "--full-name", "-z"],
    });
    expect(runner.requests[0]?.githubAuth).toBeUndefined();
  });

  it("preserves leading whitespace in scoped dirty file inventories", async () => {
    const runner = new FakeProcessRunner([
      result(" tracked.txt\0"),
      result(" untracked.txt\0"),
    ]);
    expect(await new GitAdapter(runner, ".").dirtyPaths()).toEqual([
      " tracked.txt",
      " untracked.txt",
    ]);
  });

  it("lists local commits after a known head for dirty continuation briefs", async () => {
    const base = "a".repeat(40);
    const commit = "b".repeat(40);
    const runner = new FakeProcessRunner([
      result(`${commit}\x1fResume interrupted work\0`),
    ]);
    expect(await new GitAdapter(runner, ".").commitsAfter(base)).toEqual([
      { sha: commit, subject: "Resume interrupted work" },
    ]);
    expect(runner.requests[0]).toMatchObject({
      command: "git",
      args: [
        "log",
        "-z",
        "--no-show-signature",
        "--format=%H%x1f%s",
        `${base}..HEAD`,
      ],
    });
  });

  it("fetches only an exact trusted base with an explicit transport marker", async () => {
    const sha = "c".repeat(40);
    const runner = new FakeProcessRunner([result(), result(sha)]);
    await new GitAdapter(runner, ".").fetchCommit("owner/repo", sha);
    expect(runner.requests[0]).toMatchObject({
      command: "git",
      githubAuth: true,
      args: [
        "fetch",
        "--no-tags",
        "--no-write-fetch-head",
        "https://github.com/owner/repo.git",
        sha,
      ],
    });
    expect(runner.requests[1]?.githubAuth).toBeUndefined();
  });

  it("marks HTTPS push and its remote read-back as authenticated transport", async () => {
    const sha = "a".repeat(40);
    const runner = new FakeProcessRunner([
      result(),
      result(`${sha}\trefs/heads/feature\n`),
    ]);
    await new GitAdapter(runner, ".").pushBranch(
      "owner/repo",
      "feature",
      sha,
      [],
    );
    expect(runner.requests).toHaveLength(2);
    for (const request of runner.requests) {
      expect(request.githubAuth).toBe(true);
      expect(request.args).toContain("https://github.com/owner/repo.git");
    }
  });

  it("reports the failed push instead of attempting ls-remote", async () => {
    const sha = "a".repeat(40);
    const stderr =
      "remote: Permission to owner/repo denied.\nfatal: unable to access repository";
    const runner = new FakeProcessRunner([result("", 128, stderr)]);
    await expect(
      new GitAdapter(runner, ".").pushBranch("owner/repo", "feature", sha, []),
    ).rejects.toMatchObject({
      outcome: {
        ok: false,
        code: "GIT_FAILURE",
        message: "Git push failed",
        data: {
          args: [
            "push",
            "--porcelain",
            "https://github.com/owner/repo.git",
            `${sha}:refs/heads/feature`,
          ],
          exitCode: 128,
          stderr,
          timedOut: false,
          signal: null,
        },
      },
    });
    expect(runner.requests).toHaveLength(1);
  });

  it.each([
    "refusing to allow a Personal Access Token to create or update workflow `.github/workflows/ci.yml` without `workflow` scope",
    "the token lacks the 'workflow' scope",
  ])(
    "explains workflow-scope rejection and names the changed workflows: %s",
    async (stderr) => {
      const runner = new FakeProcessRunner([result("", 1, stderr)]);
      const workflowFiles = [
        ".github/workflows/ci.yml",
        ".github/workflows/release.yaml",
      ];
      await expect(
        new GitAdapter(runner, ".").pushBranch(
          "owner/repo",
          "feature",
          "a".repeat(40),
          [...workflowFiles, ".github/README.md", "src/main.ts"],
        ),
      ).rejects.toMatchObject({
        outcome: {
          code: "GIT_FAILURE",
          message: `Git push failed: the token lacks the workflow scope required to create or update workflow files: ${workflowFiles.join(", ")}`,
          data: { exitCode: 1, stderr, workflowFiles },
        },
      });
      expect(runner.requests).toHaveLength(1);
    },
  );

  it("does not mistake other workflow failures for a missing token scope", async () => {
    const runner = new FakeProcessRunner([
      result("", 1, "remote: workflow validation failed"),
    ]);
    await expect(
      new GitAdapter(runner, ".").pushBranch(
        "owner/repo",
        "feature",
        "a".repeat(40),
        [".github/workflows/ci.yml"],
      ),
    ).rejects.toMatchObject({
      outcome: { code: "GIT_FAILURE", message: "Git push failed" },
    });
    expect(runner.requests).toHaveLength(1);
  });

  it("reports a timed-out push as unknown without a remote read", async () => {
    const runner = new FakeProcessRunner([
      {
        ...result("", 1, "push interrupted"),
        timedOut: true,
        signal: "SIGTERM",
      },
    ]);
    await expect(
      new GitAdapter(runner, ".").pushBranch(
        "owner/repo",
        "feature",
        "a".repeat(40),
        [],
      ),
    ).rejects.toMatchObject({
      outcome: {
        code: "UNKNOWN",
        data: {
          exitCode: 1,
          stderr: "push interrupted",
          timedOut: true,
          signal: "SIGTERM",
        },
      },
    });
    expect(runner.requests).toHaveLength(1);
  });

  it("rejects a successful push whose remote head does not match", async () => {
    const runner = new FakeProcessRunner([
      result(),
      result(`${"b".repeat(40)}\trefs/heads/feature\n`),
    ]);
    await expect(
      new GitAdapter(runner, ".").pushBranch(
        "owner/repo",
        "feature",
        "a".repeat(40),
        [],
      ),
    ).rejects.toMatchObject({
      outcome: {
        code: "GIT_FAILURE",
        message: "Branch publication could not be confirmed",
      },
    });
    expect(runner.requests).toHaveLength(2);
    expect(runner.requests[1]?.args?.[0]).toBe("ls-remote");
  });

  it("retries a transient ls-remote without replaying its preceding push", async () => {
    const sha = "a".repeat(40);
    const runner = new FakeProcessRunner([
      result(),
      result("", 1, "connection reset"),
      result("", 1, "TLS handshake timeout"),
      result(`${sha}\trefs/heads/feature\n`),
    ]);
    await new GitAdapter(runner, ".").pushBranch(
      "owner/repo",
      "feature",
      sha,
      [],
    );
    expect(
      runner.requests.filter((request) => request.args?.[0] === "push"),
    ).toHaveLength(1);
    expect(
      runner.requests.filter((request) => request.args?.[0] === "ls-remote"),
    ).toHaveLength(3);
  });

  it("retries an exact trusted-base fetch and still verifies the fetched SHA", async () => {
    const sha = "a".repeat(40);
    const runner = new FakeProcessRunner([
      { ...result(), timedOut: true },
      result(),
      result(sha),
    ]);
    await new GitAdapter(runner, ".").fetchCommit("owner/repo", sha);
    expect(
      runner.requests.filter((request) => request.args?.[0] === "fetch"),
    ).toHaveLength(2);
    expect(runner.requests.at(-1)?.args).toContain(`${sha}^{commit}`);
  });

  it("never marks local staging, committing or cleanliness checks for GitHub authentication", async () => {
    const sha = "b".repeat(40);
    const runner = new FakeProcessRunner([
      result(),
      result(),
      result(),
      result(sha),
    ]);
    await new GitAdapter(runner, ".").commitPaths(
      ["src/file.ts"],
      "Implement issue",
      { login: "builder", id: 12345 },
    );
    expect(runner.requests).toHaveLength(4);
    expect(
      runner.requests.every((request) => request.githubAuth !== true),
    ).toBe(true);
  });
});

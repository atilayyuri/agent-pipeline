import { describe, expect, it } from "vitest";
import { GitAdapter } from "../src/git.js";
import { FakeProcessRunner } from "../src/process.js";
import { result } from "./helpers.js";

describe("Git authentication purpose", () => {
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
    await new GitAdapter(runner, ".").pushBranch("owner/repo", "feature", sha);
    expect(runner.requests).toHaveLength(2);
    for (const request of runner.requests) {
      expect(request.githubAuth).toBe(true);
      expect(request.args).toContain("https://github.com/owner/repo.git");
    }
  });

  it("retries a transient ls-remote without replaying its preceding push", async () => {
    const sha = "a".repeat(40);
    const runner = new FakeProcessRunner([
      result(),
      result("", 1, "connection reset"),
      result("", 1, "TLS handshake timeout"),
      result(`${sha}\trefs/heads/feature\n`),
    ]);
    await new GitAdapter(runner, ".").pushBranch("owner/repo", "feature", sha);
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

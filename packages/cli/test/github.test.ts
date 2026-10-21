import { describe, expect, it } from "vitest";
import { GitHubAdapter } from "../src/github.js";
import { FakeProcessRunner } from "../src/process.js";
import { result } from "./helpers.js";

describe("GitHub adapter contracts", () => {
  it("reads repository labels across all pages", async () => {
    const runner = new FakeProcessRunner([
      result(
        JSON.stringify([
          [{ name: "status:ready" }],
          [{ name: "status:blocked" }],
        ]),
      ),
    ]);
    const github = new GitHubAdapter(runner, "owner/repo", ".");
    expect(await github.listRepositoryLabels()).toEqual([
      "status:ready",
      "status:blocked",
    ]);
    expect(runner.requests[0]?.args).toEqual([
      "api",
      "--paginate",
      "--slurp",
      "repos/owner/repo/labels?per_page=100",
      "--include",
    ]);
  });

  it.each(["{}", "[{}]", '[[{"name":null}]]'])(
    "refuses malformed repository label inventories: %s",
    async (response) => {
      const github = new GitHubAdapter(
        new FakeProcessRunner([result(response)]),
        "owner/repo",
        ".",
      );
      await expect(github.listRepositoryLabels()).rejects.toMatchObject({
        outcome: { code: "MALFORMED" },
      });
    },
  );

  it.each([
    { mergeBase: "b".repeat(40), contains: true },
    { mergeBase: "c".repeat(40), contains: false },
  ])(
    "proves immutable ancestry from the merge base: $contains",
    async ({ mergeBase, contains }) => {
      const runner = new FakeProcessRunner([
        result(JSON.stringify({ merge_base_commit: { sha: mergeBase } })),
      ]);
      const github = new GitHubAdapter(runner, "owner/repo", ".");
      expect(
        await github.isCommitAncestor("b".repeat(40), "a".repeat(40)),
      ).toBe(contains);
      expect(runner.requests[0]?.args).toEqual([
        "api",
        `repos/owner/repo/compare/${"b".repeat(40)}...${"a".repeat(40)}?per_page=1`,
        "--include",
      ]);
    },
  );

  it("recognises identical commits without a comparison request", async () => {
    const runner = new FakeProcessRunner([]);
    const github = new GitHubAdapter(runner, "owner/repo", ".");
    expect(await github.isCommitAncestor("a".repeat(40), "a".repeat(40))).toBe(
      true,
    );
    expect(runner.requests).toHaveLength(0);
  });

  it.each(["{}", '{"merge_base_commit":{"sha":"not-a-sha"}}'])(
    "fails closed on malformed ancestry: %s",
    async (response) => {
      const github = new GitHubAdapter(
        new FakeProcessRunner([result(response)]),
        "owner/repo",
        ".",
      );
      await expect(
        github.isCommitAncestor("b".repeat(40), "a".repeat(40)),
      ).rejects.toMatchObject({ outcome: { code: "MALFORMED" } });
    },
  );

  it("reads only active effective rules for the encoded branch and includes every page", async () => {
    const runner = new FakeProcessRunner([
      result(
        JSON.stringify([
          [{ type: "merge_queue" }],
          [{ type: "required_status_checks" }],
        ]),
      ),
    ]);
    const github = new GitHubAdapter(runner, "owner/repo", ".");
    expect(await github.branchRulesRaw("release/next")).toEqual([
      { type: "merge_queue" },
      { type: "required_status_checks" },
    ]);
    expect(runner.requests[0]?.args).toEqual([
      "api",
      "--paginate",
      "--slurp",
      "repos/owner/repo/rules/branches/release%2Fnext?per_page=100",
      "--include",
    ]);
  });

  it("invokes only gh and validates pull request shapes", async () => {
    const runner = new FakeProcessRunner([
      result(
        JSON.stringify({
          number: 9,
          title: "PR",
          body: "untrusted",
          state: "open",
          user: { login: "builder" },
          labels: [],
          draft: false,
          head: { sha: "a".repeat(40), ref: "feature" },
          base: { sha: "b".repeat(40), ref: "main" },
        }),
      ),
    ]);
    const github = new GitHubAdapter(runner, "owner/repo", ".");
    expect(await github.getPullRequest(9)).toMatchObject({
      headSha: "a".repeat(40),
      baseSha: "b".repeat(40),
    });
    expect(runner.requests[0]?.command).toBe("gh");
    expect(runner.requests[0]?.githubAuth).toBe(true);
    expect(runner.requests[0]?.args).toEqual([
      "api",
      "repos/owner/repo/pulls/9",
      "--include",
    ]);
  });

  it("fails closed on malformed GitHub JSON", async () => {
    const github = new GitHubAdapter(
      new FakeProcessRunner([result('{"number":"nine"}')]),
      "owner/repo",
      ".",
    );
    await expect(github.getIssue(9)).rejects.toThrow(/failed validation/);
  });

  it("retains GitHub update times on comment reads and replacements", async () => {
    const comment = {
      id: 1,
      body: "before",
      created_at: "2026-08-19T10:00:00Z",
      updated_at: "2026-08-19T10:01:00Z",
      user: { login: "builder" },
    };
    const runner = new FakeProcessRunner([
      result(JSON.stringify([[comment]])),
      result(JSON.stringify(comment)),
      result("{}"),
      result(
        JSON.stringify({
          ...comment,
          body: "after",
          updated_at: "2026-08-19T10:02:00Z",
        }),
      ),
    ]);
    const github = new GitHubAdapter(runner, "owner/repo", ".");
    expect(await github.listIssueComments(9)).toMatchObject([
      { updatedAt: comment.updated_at },
    ]);
    expect(
      await github.updateComment(1, "after", "builder", "before"),
    ).toMatchObject({
      body: "after",
      updatedAt: "2026-08-19T10:02:00Z",
    });
  });

  it("refuses stale or foreign comment replacements before writing", async () => {
    for (const [body, author, code] of [
      ["changed", "builder", "STALE"],
      ["before", "other-builder", "UNAUTHORIZED"],
    ]) {
      const runner = new FakeProcessRunner([
        result(
          JSON.stringify({
            id: 1,
            body,
            user: { login: author },
            created_at: "2026-08-19T10:00:00Z",
          }),
        ),
      ]);
      const github = new GitHubAdapter(runner, "owner/repo", ".");
      await expect(
        github.updateComment(1, "after", "builder", "before"),
      ).rejects.toMatchObject({
        outcome: { code },
      });
      expect(runner.requests).toHaveLength(1);
    }
  });

  it.each([
    "HTTP 503 temporarily unavailable",
    'Get "https://api.github.com/user": read tcp 10.0.0.2:65466->140.82.121.6:443: read: connection reset by peer',
    "error connecting to api.github.com\ncheck your internet connection or https://githubstatus.com",
  ])("classifies the transient gh failure %j", async (stderr) => {
    const github = new GitHubAdapter(
      new FakeProcessRunner(
        Array.from({ length: 3 }, () => result("", 1, stderr)),
      ),
      "owner/repo",
      ".",
    );
    await expect(github.currentActor()).rejects.toMatchObject({
      outcome: { code: "TRANSIENT", retryable: true },
    });
  });

  it("keeps a rejected token unauthorized", async () => {
    const github = new GitHubAdapter(
      new FakeProcessRunner([result("", 1, "gh: Bad credentials (HTTP 401)")]),
      "owner/repo",
      ".",
    );
    await expect(github.currentActor()).rejects.toMatchObject({
      outcome: { code: "UNAUTHORIZED", retryable: false },
    });
  });

  it("traverses an immutable diff beyond the REST 3000-file cap", async () => {
    const files = Array.from({ length: 3001 }, (_, index) => ({
      path: `src/file-${index}.ts`,
      mode: "100644",
      type: "blob",
      sha: "1".repeat(40),
    }));
    const changed = files.map((entry) => ({ ...entry, sha: "2".repeat(40) }));
    const runner = new FakeProcessRunner([
      result(JSON.stringify({ tree: { sha: "a".repeat(40) } })),
      result(JSON.stringify({ tree: { sha: "b".repeat(40) } })),
      result(JSON.stringify({ truncated: false, tree: files })),
      result(JSON.stringify({ truncated: false, tree: changed })),
    ]);
    const github = new GitHubAdapter(runner, "owner/repo", ".");
    const paths = await github.listChangedFilesComplete(
      "c".repeat(40),
      "d".repeat(40),
    );
    expect(paths).toHaveLength(3001);
    expect(
      runner.requests.some((request) =>
        request.args?.some((argument) => argument.includes("/pulls/")),
      ),
    ).toBe(false);
  });

  it("fails closed if GitHub truncates any tree", async () => {
    const runner = new FakeProcessRunner([
      result(JSON.stringify({ tree: { sha: "a".repeat(40) } })),
      result(JSON.stringify({ tree: { sha: "b".repeat(40) } })),
      result(JSON.stringify({ truncated: true, tree: [] })),
      result(JSON.stringify({ truncated: false, tree: [] })),
    ]);
    const github = new GitHubAdapter(runner, "owner/repo", ".");
    await expect(
      github.listChangedFilesComplete("c".repeat(40), "d".repeat(40)),
    ).rejects.toMatchObject({ outcome: { code: "BLOCKED" } });
  });

  it("uses additive label mutation and verifies read-back", async () => {
    const runner = new FakeProcessRunner([
      result("{}"),
      result(
        JSON.stringify({
          number: 4,
          title: "Issue",
          body: "",
          state: "open",
          user: { login: "reporter" },
          labels: [{ name: "status:claimed" }],
        }),
      ),
    ]);
    const github = new GitHubAdapter(runner, "owner/repo", ".");
    await github.addIssueLabels(4, ["status:claimed"]);
    expect(runner.requests[0]?.args).toContain("POST");
    expect(runner.requests[0]?.args?.join(" ")).toContain("/labels");
    expect(runner.requests[0]?.input).toBe(
      JSON.stringify({ labels: ["status:claimed"] }),
    );
  });

  it("passes the full expected head to gh merge", async () => {
    const sha = "a".repeat(40);
    const runner = new FakeProcessRunner([
      result(""),
      result(
        JSON.stringify({
          number: 9,
          title: "PR",
          body: "",
          state: "open",
          user: { login: "builder" },
          labels: [],
          draft: false,
          auto_merge: {},
          head: { sha, ref: "feature" },
          base: { sha: "b".repeat(40), ref: "main" },
        }),
      ),
    ]);
    const github = new GitHubAdapter(runner, "owner/repo", ".");
    await github.mergeWithExpectedHead(9, "squash", sha, false);
    expect(runner.requests[0]?.args).toEqual([
      "pr",
      "merge",
      "9",
      "--repo",
      "owner/repo",
      "--auto",
      "--match-head-commit",
      sha,
      "--squash",
    ]);
  });

  it("classifies an unconfirmed write as UNKNOWN", async () => {
    const github = new GitHubAdapter(
      new FakeProcessRunner([result("", 1, "connection reset")]),
      "owner/repo",
      ".",
    );
    await expect(
      github.addIssueLabels(4, ["status:claimed"]),
    ).rejects.toMatchObject({
      outcome: { code: "UNKNOWN", retryable: false },
    });
  });

  it("counts unresolved review threads across all GraphQL pages", async () => {
    const github = new GitHubAdapter(
      new FakeProcessRunner([
        result(
          JSON.stringify([
            {
              data: {
                repository: {
                  pullRequest: {
                    reviewThreads: {
                      nodes: [{ isResolved: false }, { isResolved: true }],
                      pageInfo: { hasNextPage: true, endCursor: "cursor" },
                    },
                  },
                },
              },
            },
            {
              data: {
                repository: {
                  pullRequest: {
                    reviewThreads: {
                      nodes: [{ isResolved: false }],
                      pageInfo: { hasNextPage: false, endCursor: null },
                    },
                  },
                },
              },
            },
          ]),
        ),
      ]),
      "owner/repo",
      ".",
    );
    expect(await github.unresolvedConversationCount(7)).toBe(2);
  });
});

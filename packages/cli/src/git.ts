import { OutcomeError } from "./outcome.js";
import type { ProcessRunner } from "./process.js";
import { lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";

export class GitAdapter {
  constructor(
    private readonly runner: ProcessRunner,
    private readonly cwd: string,
  ) {}

  private async execute(
    args: readonly string[],
    allowFailure = false,
    githubAuth = false,
    timeoutMs = 30_000,
  ): Promise<string> {
    const result = await this.runner.run({
      command: "git",
      args,
      ...(githubAuth ? { githubAuth: true } : {}),
      cwd: this.cwd,
      inheritEnv: ["PATH", "HOME", "LANG", "LC_ALL", "GIT_CONFIG_GLOBAL"],
      timeoutMs,
    });
    if (result.timedOut)
      throw new OutcomeError("GIT_FAILURE", "Git command timed out", { args });
    if (result.exitCode !== 0 && !allowFailure) {
      throw new OutcomeError("GIT_FAILURE", "Git command failed", {
        args,
        stderr: result.stderr.trim(),
      });
    }
    return args.includes("-z") ? result.stdout : result.stdout.trim();
  }

  async root(): Promise<string> {
    return await this.execute(["rev-parse", "--show-toplevel"]);
  }

  async commonDirectory(): Promise<string> {
    return await this.execute([
      "rev-parse",
      "--path-format=absolute",
      "--git-common-dir",
    ]);
  }

  async headSha(): Promise<string> {
    const sha = await this.execute(["rev-parse", "HEAD"]);
    if (!/^[0-9a-f]{40}$/.test(sha))
      throw new OutcomeError("MALFORMED", "Git returned invalid SHA");
    return sha;
  }

  async branch(): Promise<string> {
    return await this.execute(["branch", "--show-current"]);
  }

  async isClean(): Promise<boolean> {
    return (
      (await this.execute([
        "status",
        "--porcelain=v1",
        "--untracked-files=all",
      ])) === ""
    );
  }

  async assertClean(): Promise<void> {
    if (!(await this.isClean())) {
      throw new OutcomeError("DIRTY", "Repository has uncommitted changes");
    }
  }

  async remoteRepository(): Promise<string | undefined> {
    const url = await this.execute(["remote", "get-url", "origin"], true);
    const ssh = /^git@github\.com:([^/]+\/[^/]+?)(?:\.git)?$/.exec(url);
    const https = /^https:\/\/github\.com\/([^/]+\/[^/]+?)(?:\.git)?$/.exec(
      url,
    );
    return (ssh?.[1] ?? https?.[1])?.replace(/\.git$/, "");
  }

  async changedFiles(base: string, head: string): Promise<string[]> {
    const output = await this.execute([
      "diff",
      "--name-only",
      "--no-renames",
      `${base}...${head}`,
    ]);
    return output === "" ? [] : output.split("\n").filter(Boolean);
  }

  async treeEntries(ref: string): Promise<string[]> {
    const output = await this.execute(["ls-tree", "-r", "--full-tree", ref]);
    return output === "" ? [] : output.split("\n").filter(Boolean);
  }

  async hasCommit(sha: string): Promise<boolean> {
    const result = await this.runner.run({
      command: "git",
      args: ["cat-file", "-e", `${sha}^{commit}`],
      cwd: this.cwd,
      inheritEnv: ["PATH", "HOME", "LANG", "LC_ALL", "GIT_CONFIG_GLOBAL"],
      timeoutMs: 30_000,
    });
    if (result.timedOut) {
      throw new OutcomeError("GIT_FAILURE", "Git object check timed out");
    }
    return result.exitCode === 0;
  }

  async isAncestor(ancestor: string, descendant: string): Promise<boolean> {
    const result = await this.runner.run({
      command: "git",
      args: ["merge-base", "--is-ancestor", ancestor, descendant],
      cwd: this.cwd,
      inheritEnv: ["PATH", "HOME", "LANG", "LC_ALL", "GIT_CONFIG_GLOBAL"],
      timeoutMs: 30_000,
    });
    if (result.timedOut) {
      throw new OutcomeError("GIT_FAILURE", "Git ancestry check timed out");
    }
    if (result.exitCode === 0) return true;
    if (result.exitCode === 1) return false;
    throw new OutcomeError("GIT_FAILURE", "Git ancestry check failed", {
      stderr: result.stderr.trim(),
    });
  }

  async showFile(ref: string, filePath: string): Promise<string> {
    const output = await this.execute(["show", `${ref}:${filePath}`], true);
    if (output === "") {
      throw new OutcomeError(
        "NOT_FOUND",
        `File not found at ${ref}: ${filePath}`,
      );
    }
    return output;
  }

  async dirtyPaths(): Promise<string[]> {
    const tracked = await this.execute([
      "diff",
      "--name-only",
      "--no-renames",
      "-z",
      "HEAD",
    ]);
    const untracked = await this.execute([
      "ls-files",
      "--others",
      "--exclude-standard",
      "-z",
    ]);
    return [
      ...new Set(`${tracked}\0${untracked}`.split("\0").filter(Boolean)),
    ].sort();
  }

  async worktreePaths(): Promise<string[]> {
    // `git ls-files --others` without --exclude-standard, -x or -X also lists
    // ignored files. That is deliberate: formatter writes to ignored files must
    // fail the scope check, so do not add exclude flags here.
    const output = await this.execute([
      "ls-files",
      "--cached",
      "--others",
      "--full-name",
      "-z",
    ]);
    return [...new Set(output.split("\0").filter(Boolean))].sort();
  }

  async worktreeFingerprint(): Promise<string> {
    const root = await this.root();
    const status = await this.execute([
      "status",
      "--porcelain=v1",
      "-z",
      "--untracked-files=all",
    ]);
    const present: string[] = [];
    for (const file of await this.dirtyPaths()) {
      try {
        await lstat(path.join(root, file));
        present.push(file);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    const blobs =
      present.length === 0
        ? ""
        : await this.execute([
            "hash-object",
            "--no-filters",
            "--",
            ...present.map((file) => path.join(root, file)),
          ]);
    return createHash("sha256")
      .update(JSON.stringify([status, present, blobs]))
      .digest("hex");
  }

  async statePath(...segments: string[]): Promise<string> {
    const gitDirectory = await this.execute([
      "rev-parse",
      "--absolute-git-dir",
    ]);
    const directory = path.join(
      gitDirectory,
      "agent-pipeline",
      ...segments.slice(0, -1),
    );
    await mkdir(directory, { recursive: true });
    return path.join(directory, segments.at(-1)!);
  }

  async commitPaths(
    paths: readonly string[],
    message: string,
    actor: { login: string; id: number },
  ): Promise<string> {
    await this.execute(["--literal-pathspecs", "add", "--", ...paths]);
    await this.execute([
      "-c",
      `user.name=${actor.login}`,
      "-c",
      `user.email=${actor.id}+${actor.login}@users.noreply.github.com`,
      "commit",
      "--message",
      message,
    ]);
    await this.assertClean();
    return await this.headSha();
  }

  async assertNoOperation(): Promise<void> {
    const directory = await this.execute(["rev-parse", "--absolute-git-dir"]);
    for (const name of [
      "MERGE_HEAD",
      "MERGE_AUTOSTASH",
      "CHERRY_PICK_HEAD",
      "REVERT_HEAD",
      "rebase-merge",
      "rebase-apply",
      "sequencer",
      "BISECT_LOG",
    ]) {
      try {
        await lstat(path.join(directory, name));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw error;
      }
      throw new OutcomeError(
        "BLOCKED",
        "An existing Git operation requires operator resolution",
        { operation: name },
      );
    }
  }

  async fetchCommit(repository: string, sha: string): Promise<void> {
    if (
      !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository) ||
      !/^[0-9a-f]{40}$/.test(sha)
    ) {
      throw new OutcomeError(
        "INVALID_INPUT",
        "Trusted-base fetch requires an exact repository and commit SHA",
      );
    }
    await this.execute(
      [
        "fetch",
        "--no-tags",
        "--no-write-fetch-head",
        `https://github.com/${repository}.git`,
        sha,
      ],
      false,
      true,
      60_000,
    );
    if (
      (await this.execute(["rev-parse", "--verify", `${sha}^{commit}`])) !== sha
    ) {
      throw new OutcomeError(
        "STALE",
        "Fetched base differs from the trusted commit",
      );
    }
  }

  private async readOperationState(
    directory: string,
    name: string,
  ): Promise<string | undefined> {
    const file = path.join(directory, name);
    try {
      const info = await lstat(file);
      if (!info.isFile() || info.isSymbolicLink()) {
        throw new OutcomeError(
          "BLOCKED",
          "Merge ownership metadata is not a regular file",
        );
      }
      return await readFile(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }

  async mergeTrustedBase(
    baseSha: string,
    expected: { sha: string; branch: string },
    actor: { login: string; id: number },
    keepConflicts = false,
  ): Promise<{ sha: string; idempotent: boolean }> {
    await this.assertClean();
    await this.assertNoOperation();
    if (
      (await this.headSha()) !== expected.sha ||
      (await this.branch()) !== expected.branch
    ) {
      throw new OutcomeError(
        "MOVED",
        "Owned branch changed before base synchronization",
      );
    }
    if (await this.isAncestor(baseSha, expected.sha))
      return { sha: expected.sha, idempotent: true };
    // Not every merge strategy honors --no-overwrite-ignore for ignored files.
    const changes = await this.execute([
      "diff",
      "--raw",
      "-z",
      "--no-renames",
      "--no-ext-diff",
      "--no-textconv",
      "--diff-filter=AT",
      expected.sha,
      baseSha,
    ]);
    if (changes.includes("\uFFFD")) {
      throw new OutcomeError(
        "BLOCKED",
        "Base synchronization cannot safely interpret non-UTF-8 paths",
      );
    }
    const incoming = changes.split("\0").filter((_, index) => index % 2 === 1);
    for (let offset = 0; offset < incoming.length; offset += 32) {
      const paths = incoming.slice(offset, offset + 32);
      const ignored = await this.execute([
        "--literal-pathspecs",
        "ls-files",
        "--others",
        "--ignored",
        "--exclude-standard",
        "--directory",
        "-z",
        "--",
        ...paths,
      ]);
      if (ignored !== "") {
        throw new OutcomeError(
          "BLOCKED",
          "Ignored local files would be overwritten by the trusted base; operator resolution is required",
          {
            beforeSha: expected.sha,
            baseSha,
            branch: expected.branch,
            restored: true,
            paths,
          },
        );
      }
    }
    const directory = await this.execute(["rev-parse", "--absolute-git-dir"]);
    const marker = `Agent-pipeline-sync: ${randomUUID()}`;
    const message = `Merge trusted base ${baseSha}\n\n${marker}`;
    let failed = false;
    try {
      const result = await this.runner.run({
        command: "git",
        args: [
          "-c",
          `user.name=${actor.login}`,
          "-c",
          `user.email=${actor.id}+${actor.login}@users.noreply.github.com`,
          "merge",
          "--no-ff",
          "--no-edit",
          "--no-autostash",
          "--no-overwrite-ignore",
          "--message",
          message,
          baseSha,
        ],
        cwd: this.cwd,
        inheritEnv: ["PATH", "HOME", "LANG", "LC_ALL", "GIT_CONFIG_GLOBAL"],
        timeoutMs: 60_000,
      });
      failed =
        result.exitCode !== 0 || result.timedOut || result.signal !== null;
    } catch {
      failed = true;
    }
    if (failed) {
      let restored = false;
      let kept = false;
      let conflicts: string[] = [];
      try {
        const readState = async (name: string) =>
          await this.readOperationState(directory, name);
        const merge = await readState("MERGE_HEAD");
        if (
          (await this.headSha()) !== expected.sha ||
          (await this.branch()) !== expected.branch
        ) {
          throw new OutcomeError(
            "BLOCKED",
            "Branch ownership changed during merge",
          );
        }
        if (merge !== undefined) {
          if (
            merge.trim() !== baseSha ||
            !(await readState("MERGE_MSG"))?.includes(marker) ||
            (await readState("MERGE_AUTOSTASH")) !== undefined
          ) {
            throw new OutcomeError(
              "BLOCKED",
              "Refusing to abort a merge that cannot be attributed to this synchronization",
            );
          }
          conflicts = (
            await this.execute(["diff", "--name-only", "--diff-filter=U", "-z"])
          )
            .split("\0")
            .filter(Boolean);
          if (keepConflicts && conflicts.length > 0) kept = true;
          else await this.execute(["merge", "--abort"]);
        }
        if (!kept) {
          await this.assertClean();
          await this.assertNoOperation();
          restored =
            (await this.headSha()) === expected.sha &&
            (await this.branch()) === expected.branch;
        }
      } catch {
        // Never reset history or remove files when exact cleanup cannot be proven.
      }
      if (kept) {
        throw new OutcomeError(
          "BLOCKED",
          "Base merge conflicted; the merge is kept for resolution",
          {
            beforeSha: expected.sha,
            baseSha,
            branch: expected.branch,
            restored: false,
            kept: true,
            conflicts,
            remedy:
              "Resolve the conflicted paths in place, then run `build sync --continue`; `git merge --abort` discards the attempt",
          },
        );
      }
      throw new OutcomeError(
        "BLOCKED",
        restored
          ? "Base merge failed or conflicted; the clean pre-state is restored. Operator resolution is required"
          : "Base merge failed; exact cleanup could not be proven. Operator inspection is required",
        {
          beforeSha: expected.sha,
          baseSha,
          branch: expected.branch,
          restored,
          conflicts,
          ...(restored && conflicts.length > 0
            ? {
                remedy:
                  "Run `build sync --keep-conflicts` to resolve the conflict in place, then `build sync --continue`",
              }
            : {}),
        },
      );
    }
    const sha = await this.headSha();
    const parents = (
      await this.execute(["rev-list", "--parents", "-n", "1", sha])
    ).split(/\s+/);
    if (
      (await this.branch()) !== expected.branch ||
      parents.length !== 3 ||
      parents[1] !== expected.sha ||
      parents[2] !== baseSha
    ) {
      throw new OutcomeError(
        "UNKNOWN",
        "Merge history differs from the owned branch and exact trusted base; publication is not authorized",
      );
    }
    await this.assertClean();
    await this.assertNoOperation();
    return { sha, idempotent: false };
  }

  async completeTrustedBaseMerge(
    baseSha: string,
    expected: { sha: string; branch: string },
    actor: { login: string; id: number },
  ): Promise<{ sha: string; resolved: string[] }> {
    const directory = await this.execute(["rev-parse", "--absolute-git-dir"]);
    const merge = await this.readOperationState(directory, "MERGE_HEAD");
    if (merge === undefined) {
      throw new OutcomeError(
        "BLOCKED",
        "No kept trusted-base merge is in progress",
      );
    }
    if (merge.trim() !== baseSha) {
      throw new OutcomeError(
        "STALE",
        "The kept merge does not target the current trusted base",
        {
          mergeHead: merge.trim(),
          baseSha,
          remedy:
            "Run `git merge --abort`, then `build sync --keep-conflicts` again",
        },
      );
    }
    const marker = new RegExp(
      `^Merge trusted base ${baseSha}\n\n(Agent-pipeline-sync: [0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})\n`,
    ).exec((await this.readOperationState(directory, "MERGE_MSG")) ?? "")?.[1];
    if (marker === undefined) {
      throw new OutcomeError(
        "BLOCKED",
        "Refusing to complete a merge that build sync did not start",
      );
    }
    for (const name of [
      "MERGE_AUTOSTASH",
      "CHERRY_PICK_HEAD",
      "REVERT_HEAD",
      "rebase-merge",
      "rebase-apply",
      "sequencer",
      "BISECT_LOG",
    ]) {
      try {
        await lstat(path.join(directory, name));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw error;
      }
      throw new OutcomeError(
        "BLOCKED",
        "An existing Git operation requires operator resolution",
        { operation: name },
      );
    }
    if (
      (await this.headSha()) !== expected.sha ||
      (await this.branch()) !== expected.branch
    ) {
      throw new OutcomeError(
        "MOVED",
        "Owned branch changed while the merge was kept",
      );
    }
    const root = await this.root();
    const automatic = await this.runner.run({
      command: "git",
      args: [
        "merge-tree",
        "--write-tree",
        "--name-only",
        "--no-messages",
        "-z",
        expected.sha,
        baseSha,
      ],
      cwd: this.cwd,
      inheritEnv: ["PATH", "HOME", "LANG", "LC_ALL", "GIT_CONFIG_GLOBAL"],
      timeoutMs: 60_000,
    });
    if (
      automatic.timedOut ||
      (automatic.exitCode !== 0 && automatic.exitCode !== 1)
    ) {
      throw new OutcomeError(
        "GIT_FAILURE",
        "Git could not recompute the automatic merge",
        { stderr: automatic.stderr.trim() },
      );
    }
    const [automaticTree, ...conflicted] = automatic.stdout
      .split("\0")
      .filter(Boolean);
    const resolved = [...new Set(conflicted)].sort();
    const unmerged = (
      await this.execute(["diff", "--name-only", "--diff-filter=U", "-z"])
    )
      .split("\0")
      .filter(Boolean);
    // Staging a resolved path removes it from the unmerged list, so the scan
    // and the staging below cover every recomputed conflict. Only those paths
    // are staged, so the scanned working-tree content is what gets committed.
    const candidates = [...new Set([...resolved, ...unmerged])];
    const markers: string[] = [];
    const present: string[] = [];
    for (const file of candidates) {
      const full = path.join(root, file);
      try {
        const stats = await lstat(full);
        present.push(file);
        if (
          stats.isFile() &&
          /^(?:<{7}|>{7})(?: |$)/m.test(await readFile(full, "utf8"))
        ) {
          markers.push(file);
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    if (markers.length > 0) {
      throw new OutcomeError(
        "BLOCKED",
        "Conflict markers remain in the conflicted paths",
        { paths: markers },
      );
    }
    const indexed =
      candidates.length === 0
        ? []
        : (
            await this.execute([
              "--literal-pathspecs",
              "ls-files",
              "--cached",
              "-z",
              "--",
              ...candidates,
            ])
          )
            .split("\0")
            .filter(Boolean);
    const staged = candidates.filter(
      (file) => present.includes(file) || indexed.includes(file),
    );
    if (staged.length > 0) {
      await this.execute([
        "--literal-pathspecs",
        "add",
        "--all",
        "--",
        ...staged,
      ]);
    }
    const untracked = await this.execute([
      "ls-files",
      "--others",
      "--exclude-standard",
      "-z",
    ]);
    const unstaged = await this.execute(["diff", "--name-only", "-z"]);
    if (untracked !== "" || unstaged !== "") {
      throw new OutcomeError(
        "BLOCKED",
        "Conflict resolution may change only the conflicted paths",
        {
          untracked: untracked.split("\0").filter(Boolean),
          unstaged: unstaged.split("\0").filter(Boolean),
        },
      );
    }
    const tree = await this.execute(["write-tree"]);
    const changed = (
      await this.execute([
        "diff",
        "--name-only",
        "--no-renames",
        "-z",
        automaticTree!,
        tree,
      ])
    )
      .split("\0")
      .filter(Boolean);
    const outside = changed.filter((file) => !resolved.includes(file));
    if (outside.length > 0) {
      throw new OutcomeError(
        "BLOCKED",
        "Conflict resolution may change only the conflicted paths",
        { outside, conflicts: resolved },
      );
    }
    if (resolved.some((file) => /[\r\n]/.test(file))) {
      throw new OutcomeError(
        "BLOCKED",
        "Conflicted paths cannot be recorded in a commit message",
      );
    }
    const message = [
      `Merge trusted base ${baseSha}`,
      "",
      "Resolved conflicts:",
      ...resolved.map((file) => `  ${file}`),
      "",
      marker,
      "",
    ].join("\n");
    await this.execute([
      "-c",
      `user.name=${actor.login}`,
      "-c",
      `user.email=${actor.id}+${actor.login}@users.noreply.github.com`,
      "commit",
      "--cleanup=verbatim",
      "--message",
      message,
    ]);
    const sha = await this.headSha();
    const parents = (
      await this.execute(["rev-list", "--parents", "-n", "1", sha])
    ).split(/\s+/);
    if (
      (await this.branch()) !== expected.branch ||
      parents.length !== 3 ||
      parents[1] !== expected.sha ||
      parents[2] !== baseSha ||
      (await this.execute(["rev-parse", `${sha}^{tree}`])) !== tree
    ) {
      throw new OutcomeError(
        "UNKNOWN",
        "Merge history differs from the owned branch, exact trusted base and resolved tree; publication is not authorized",
      );
    }
    await this.assertClean();
    await this.assertNoOperation();
    return { sha, resolved };
  }

  async commitsNotBy(
    base: string,
    head: string,
    email: string,
  ): Promise<Array<{ sha: string; author: string; committer: string }>> {
    const output = await this.execute([
      "log",
      "-z",
      "--no-show-signature",
      "--format=%H%x1f%ae%x1f%ce",
      head,
      "--not",
      base,
      "--",
    ]);
    return output
      .split("\0")
      .filter(Boolean)
      .map((entry) => {
        const [sha = "", author = "", committer = ""] = entry
          .trim()
          .split("\x1f");
        return { sha, author, committer };
      })
      .filter(
        (commit) =>
          commit.author.toLowerCase() !== email.toLowerCase() ||
          commit.committer.toLowerCase() !== email.toLowerCase(),
      );
  }

  async pushBranch(
    repository: string,
    branch: string,
    sha: string,
  ): Promise<void> {
    const remote = `https://github.com/${repository}.git`;
    const result = await this.runner.run({
      command: "git",
      args: ["push", "--porcelain", remote, `${sha}:refs/heads/${branch}`],
      githubAuth: true,
      cwd: this.cwd,
      inheritEnv: [
        "PATH",
        "HOME",
        "LANG",
        "LC_ALL",
        "GH_TOKEN",
        "GITHUB_TOKEN",
        "GH_HOST",
        "XDG_CONFIG_HOME",
      ],
      timeoutMs: 60_000,
    });
    const published = await this.execute(
      ["ls-remote", "--exit-code", remote, `refs/heads/${branch}`],
      false,
      true,
    );
    if (published.split(/\s+/)[0] !== sha) {
      throw new OutcomeError(
        result.timedOut ? "UNKNOWN" : "GIT_FAILURE",
        "Branch publication could not be confirmed",
      );
    }
  }

  async prepareReview(
    repository: string,
    baseSha: string,
    headSha: string,
  ): Promise<{
    directory: string;
    diffFile: string;
  }> {
    await this.assertClean();
    const root = await this.root();
    const gitDirectory = await this.execute([
      "rev-parse",
      "--absolute-git-dir",
    ]);
    const directory = path.join(
      gitDirectory,
      "agent-pipeline",
      "reviews",
      `${baseSha}-${headSha}`,
    );
    await mkdir(directory, { recursive: true });
    const objects = path.join(directory, "objects.git");
    const run = async (args: string[], githubAuth = false) => {
      const result = await this.runner.run({
        command: "git",
        args,
        ...(githubAuth ? { githubAuth: true } : {}),
        cwd: root,
        inheritEnv: [
          "PATH",
          "HOME",
          "LANG",
          "LC_ALL",
          "GH_TOKEN",
          "GITHUB_TOKEN",
          "GH_HOST",
          "XDG_CONFIG_HOME",
        ],
        timeoutMs: 60_000,
        maxOutputBytes: 32 * 1024 * 1024,
      });
      if (result.exitCode !== 0 || result.timedOut) {
        throw new OutcomeError(
          "GIT_FAILURE",
          "Immutable review acquisition failed",
        );
      }
      return result.stdout;
    };
    await run(["init", "--bare", "--quiet", objects]);
    for (const sha of [baseSha, headSha]) {
      await run(
        [
          "--git-dir",
          objects,
          "fetch",
          "--no-tags",
          "--no-write-fetch-head",
          `https://github.com/${repository}.git`,
          sha,
        ],
        true,
      );
      const actual = await run([
        "--git-dir",
        objects,
        "rev-parse",
        `${sha}^{commit}`,
      ]);
      if (actual.trim() !== sha) {
        throw new OutcomeError(
          "STALE",
          "Fetched review object differs from requested commit",
        );
      }
    }
    const patch = await run([
      "--git-dir",
      objects,
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--binary",
      "--no-renames",
      baseSha,
      headSha,
      "--",
    ]);
    const diffFile = path.join(directory, "review.patch");
    await writeFile(diffFile, patch, { mode: 0o600 });
    if ((await readFile(diffFile, "utf8")) !== patch) {
      throw new OutcomeError(
        "UNKNOWN",
        "Immutable review patch failed read-back",
      );
    }
    await this.assertClean();
    return { directory, diffFile };
  }
}

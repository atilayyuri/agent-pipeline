import { OutcomeError } from "./outcome.js";
import type { ProcessRunner } from "./process.js";
import {
  lstat,
  mkdir,
  readFile,
  readlink,
  rm,
  writeFile,
} from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { isTransientGitHubFailure } from "./github.js";
import { retryTransient } from "./transient-retry.js";
import { z } from "zod";

const syncPath = z
  .string()
  .min(1)
  .refine(
    (file) =>
      !path.isAbsolute(file) &&
      !/[\0\r\n\uFFFD]/.test(file) &&
      !file
        .split(/[\\/]/)
        .some((segment) => ["", ".", "..", ".git"].includes(segment)),
  );
const syncWorkSchema = z.object({
  version: z.literal(1),
  issue: z.number().int().positive(),
  laneNonce: z.string().uuid(),
  branch: z.string().min(1),
  beforeSha: z.string().regex(/^[0-9a-f]{40}$/),
  baseSha: z.string().regex(/^[0-9a-f]{40}$/),
  sha: z.string().regex(/^[0-9a-f]{40}$/),
  snapshot: z.string().regex(/^[0-9a-f]{40}$/),
  snapshotRef: z.string().regex(/^refs\/agent-pipeline\/sync\/[0-9a-f-]{36}$/),
  paths: z.array(syncPath),
  conflicts: z.array(syncPath),
  protectedFingerprint: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
  phase: z.enum(["saved", "merge", "apply", "conflicted"]),
});

type SyncWork = z.infer<typeof syncWorkSchema>;
export type SyncWorkScope = Pick<SyncWork, "issue" | "laneNonce">;

export const RANGE_DIFF_FORMAT = "agent-pipeline-range-diff:v1\n";

const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

// Every option that can change the bytes of a diff is pinned here, so user,
// repository and worktree configuration (including .gitattributes) cannot make
// the builder and the reviewer digest the same range differently. Git offers
// no switch for $GIT_COMMON_DIR/info/attributes; every worktree of a
// repository shares it, and a change to it can only turn text hunks into a
// blob-id-bound binary section, which yields a different digest, never a
// shared one.
const PINNED_DIFF = [
  `--attr-source=${EMPTY_TREE}`,
  "-c",
  "core.quotePath=true",
  "-c",
  "core.attributesFile=/dev/null",
  "-c",
  "diff.noprefix=false",
  "-c",
  "diff.mnemonicPrefix=false",
  "-c",
  "diff.relative=false",
  "-c",
  "diff.external=",
  "-c",
  "diff.orderFile=/dev/null",
  "-c",
  "diff.suppressBlankEmpty=false",
  "diff",
  "--no-color",
  "--no-ext-diff",
  "--no-textconv",
  "--full-index",
  "--no-renames",
  "--diff-algorithm=myers",
  "--indent-heuristic",
  "--inter-hunk-context=0",
  "--ignore-submodules=none",
  "--submodule=short",
  "--src-prefix=a/",
  "--dst-prefix=b/",
] as const;

const INDEX_LINE = /^index [0-9a-f]+\.\.[0-9a-f]+(?: [0-7]{6})?$/;
const HUNK_HEADER = /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/;

/**
 * Canonicalizes a pinned `git diff` so that only the judged content remains.
 *
 * In a section with text hunks the `index` line is dropped (whole-file blob ids
 * change when a rebase edits unrelated lines of the same file) and each hunk
 * header drops only its function-context suffix. The start lines stay: hunk
 * text alone cannot tell identical blocks apart, so without them an approved
 * change could move to another block and keep its digest. A rebase that shifts
 * lines above a hunk therefore needs a new review. A section with no text
 * hunks, such as a binary change, keeps its full-index `index` line so the blob
 * ids bind it.
 * Input is latin1-decoded bytes, so the mapping back to bytes is lossless.
 */
export function normalizeRangeDiff(diff: string): string {
  if (diff === "") return "";
  const lines = diff.split("\n");
  if (lines.at(-1) === "") lines.pop();
  if (!lines[0]?.startsWith("diff --git ")) {
    throw new OutcomeError("MALFORMED", "Range diff has an unexpected format");
  }
  const sections: string[][] = [];
  for (const line of lines) {
    // Hunk body lines always carry a one-character prefix, so only a file
    // header can start with `diff --git `.
    if (line.startsWith("diff --git ")) sections.push([line]);
    else sections.at(-1)!.push(line);
  }
  const output: string[] = [];
  for (const section of sections) {
    const firstHunk = section.findIndex((line) => line.startsWith("@@ "));
    const header = firstHunk === -1 ? section : section.slice(0, firstHunk);
    for (const line of header) {
      if (firstHunk !== -1 && INDEX_LINE.test(line)) continue;
      output.push(line);
    }
    if (firstHunk === -1) continue;
    for (const line of section.slice(firstHunk)) {
      const hunk = HUNK_HEADER.exec(line);
      if (hunk !== null) {
        output.push(hunk[0]);
      } else if (line.startsWith("@@")) {
        throw new OutcomeError("MALFORMED", "Range diff has an invalid hunk");
      } else {
        output.push(line);
      }
    }
  }
  return `${output.join("\n")}\n`;
}

export function rangeDigestFromDiff(diff: Buffer): string {
  const normalized = normalizeRangeDiff(diff.toString("latin1"));
  if (normalized === "") {
    throw new OutcomeError("BLOCKED", "Range has no changed content");
  }
  return createHash("sha256")
    .update(Buffer.from(`${RANGE_DIFF_FORMAT}${normalized}`, "latin1"))
    .digest("hex");
}

export interface RangeInspection {
  tip: string;
  files: string[];
  changedLines: number | undefined;
  contentDigest: string;
  commits: Array<{ sha: string; subject: string }>;
}

function assertRangeSha(value: string, name: string): void {
  if (!/^[0-9a-f]{40}$/.test(value)) {
    throw new OutcomeError(
      "INVALID_INPUT",
      `${name} must be a full lowercase commit SHA`,
    );
  }
}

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
    const repeatable =
      githubAuth && ["fetch", "ls-remote"].includes(args[0] ?? "");
    const action = () =>
      this.executeOnce(args, allowFailure, githubAuth, timeoutMs, repeatable);
    return repeatable
      ? await retryTransient(`GitHub git ${args[0]!}`, action)
      : await action();
  }

  private async executeOnce(
    args: readonly string[],
    allowFailure: boolean,
    githubAuth: boolean,
    timeoutMs: number,
    repeatable: boolean,
  ): Promise<string> {
    const result = await this.runner.run({
      command: "git",
      args,
      ...(githubAuth ? { githubAuth: true } : {}),
      cwd: this.cwd,
      inheritEnv: ["PATH", "HOME", "LANG", "LC_ALL", "GIT_CONFIG_GLOBAL"],
      timeoutMs,
    });
    if (
      repeatable &&
      (result.timedOut ||
        (result.exitCode !== 0 &&
          result.signal === null &&
          isTransientGitHubFailure(result.stderr)))
    ) {
      throw new OutcomeError("TRANSIENT", "GitHub Git read failed", {
        operation: args[0],
        detail: result.stderr.trim().slice(0, 2_000),
      });
    }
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

  async remoteBranchExists(
    repository: string,
    branch: string,
  ): Promise<boolean> {
    const ref = `refs/heads/${branch}`;
    await this.execute(["check-ref-format", ref]);
    const output = await this.execute(
      ["ls-remote", "--heads", `https://github.com/${repository}.git`, ref],
      false,
      true,
    );
    if (output === "") return false;
    const [sha, actualRef, ...extra] = output.split(/\s+/);
    if (
      !/^[0-9a-f]{40}$/.test(sha ?? "") ||
      actualRef !== ref ||
      extra.length > 0
    ) {
      throw new OutcomeError(
        "MALFORMED",
        "Remote branch read returned an unexpected ref",
        { branch, output },
      );
    }
    return true;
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

  async isCommitOnRemote(repository: string, sha: string): Promise<boolean> {
    assertRangeSha(sha, "head");
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) {
      throw new OutcomeError("INVALID_INPUT", "Invalid remote repository");
    }
    const output = await this.execute(
      [
        "ls-remote",
        "--heads",
        "--tags",
        `https://github.com/${repository}.git`,
      ],
      false,
      true,
    );
    const refs = new Map<string, string>();
    for (const line of output === "" ? [] : output.split("\n")) {
      const [head, ref, ...extra] = line.split(/\s+/);
      if (
        !/^[0-9a-f]{40}$/.test(head ?? "") ||
        !/^refs\/(?:heads|tags)\/\S+$/.test(ref ?? "") ||
        extra.length > 0
      ) {
        throw new OutcomeError("MALFORMED", "Invalid remote ref inventory", {
          output,
        });
      }
      refs.set(ref!, head!);
    }
    const tips = new Set(
      [...refs].filter(([ref]) => !refs.has(`${ref}^{}`)).map(([, tip]) => tip),
    );
    if (tips.has(sha)) return true;
    for (const tip of tips) {
      await this.fetchObject(repository, tip);
      const kind = await this.execute(["cat-file", "-t", tip]);
      if (!["commit", "tag", "tree", "blob"].includes(kind)) {
        throw new OutcomeError("MALFORMED", "Invalid remote object type", {
          tip,
          kind,
        });
      }
      if (kind === "commit" && (await this.isAncestor(sha, tip))) return true;
    }
    return false;
  }

  async trackedDirtyPaths(): Promise<string[]> {
    const paths = await Promise.all(
      [[], ["--cached", "HEAD"]].map((scope) =>
        this.execute([
          "diff",
          "--name-only",
          "--no-renames",
          "--ignore-submodules=untracked",
          "-z",
          ...scope,
        ]),
      ),
    );
    return [...new Set(paths.flatMap((output) => output.split("\0")))]
      .filter(Boolean)
      .sort();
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

  async commitsAfter(
    baseSha: string,
  ): Promise<Array<{ sha: string; subject: string }>> {
    assertRangeSha(baseSha, "base");
    const output = await this.execute([
      "log",
      "-z",
      "--no-show-signature",
      "--format=%H%x1f%s",
      `${baseSha}..HEAD`,
    ]);
    return output
      .split("\0")
      .filter(Boolean)
      .map((entry) => {
        const [sha = "", subject = ""] = entry.split("\x1f");
        if (!/^[0-9a-f]{40}$/.test(sha)) {
          throw new OutcomeError(
            "MALFORMED",
            "Git returned an invalid local commit inventory",
          );
        }
        return { sha, subject };
      });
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

  private async fetchObject(repository: string, sha: string): Promise<void> {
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
  }

  async fetchCommit(repository: string, sha: string): Promise<void> {
    await this.fetchObject(repository, sha);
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

  private async syncWork(): Promise<SyncWork | undefined> {
    const directory = await this.execute(["rev-parse", "--absolute-git-dir"]);
    const text = await this.readOperationState(
      directory,
      "agent-pipeline-sync-work.json",
    );
    if (text === undefined) return undefined;
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      throw new OutcomeError(
        "MALFORMED",
        "Saved synchronization state is unreadable",
      );
    }
    const parsed = syncWorkSchema.safeParse(value);
    if (!parsed.success)
      throw new OutcomeError(
        "MALFORMED",
        "Saved synchronization state is invalid",
      );
    return parsed.data;
  }

  private async writeSyncWork(work: SyncWork, create = false): Promise<void> {
    if (!syncWorkSchema.safeParse(work).success)
      throw new OutcomeError(
        "BLOCKED",
        "Builder synchronization cannot safely record these paths",
      );
    const directory = await this.execute(["rev-parse", "--absolute-git-dir"]);
    await writeFile(
      path.join(directory, "agent-pipeline-sync-work.json"),
      `${JSON.stringify(work)}\n`,
      { mode: 0o600, ...(create ? { flag: "wx" } : {}) },
    );
  }

  private async clearSyncWork(): Promise<void> {
    const directory = await this.execute(["rev-parse", "--absolute-git-dir"]);
    await rm(path.join(directory, "agent-pipeline-sync-work.json"));
  }

  private async protectedWorkFingerprint(work: SyncWork): Promise<string> {
    const hash = createHash("sha256");
    const root = await this.root();
    for (const file of work.paths.filter(
      (file) => !work.conflicts.includes(file),
    )) {
      hash.update(`${file}\0`);
      try {
        const full = path.join(root, file);
        const stat = await lstat(full);
        hash.update(`${stat.mode}\0`);
        if (stat.isSymbolicLink()) hash.update(await readlink(full));
        else if (stat.isFile()) hash.update(await readFile(full));
        else
          throw new OutcomeError(
            "BLOCKED",
            "Cannot fingerprint a preserved builder path",
            { path: file },
          );
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        hash.update("absent");
      }
      hash.update("\0");
    }
    return hash.digest("hex");
  }

  syncConflict(work: SyncWork): OutcomeError {
    return new OutcomeError(
      "BLOCKED",
      "Trusted-base synchronization kept conflicts and preserved builder work",
      {
        beforeSha: work.beforeSha,
        baseSha: work.baseSha,
        sha: work.sha,
        branch: work.branch,
        restored: false,
        kept: true,
        conflicts: work.conflicts,
        preservedPaths: work.paths,
        snapshot: work.snapshot,
        snapshotRef: work.snapshotRef,
        syncWork: true,
        remedy:
          "Resolve only the reported conflicts, then run `build sync --continue`; preserved edits still require build commit",
      },
    );
  }

  async pendingSyncWork(
    baseSha: string,
    expected: { sha: string; branch: string },
    scope: SyncWorkScope,
  ): Promise<SyncWork | undefined> {
    const work = await this.syncWork();
    if (work === undefined) return undefined;
    if (
      work.issue !== scope.issue ||
      work.laneNonce !== scope.laneNonce ||
      work.branch !== expected.branch ||
      work.sha !== expected.sha ||
      work.baseSha !== baseSha ||
      (await this.execute(["rev-parse", "--verify", work.snapshotRef])) !==
        work.snapshot
    ) {
      throw new OutcomeError(
        "STALE",
        "Saved synchronization no longer matches the owned lane and trusted base",
        {
          snapshotRef: work.snapshotRef,
        },
      );
    }
    if (work.phase === "conflicted") {
      if (work.protectedFingerprint === undefined)
        throw new OutcomeError(
          "MALFORMED",
          "Saved conflict state has no preserved-work fingerprint",
        );
      if (!(await this.isAncestor(baseSha, expected.sha)))
        throw new OutcomeError(
          "MOVED",
          "Saved work is not on the trusted base",
        );
    }
    if (
      !["merge", "conflicted"].includes(work.phase) ||
      work.conflicts.length === 0
    ) {
      throw new OutcomeError(
        "BLOCKED",
        "Interrupted synchronization requires inspection; the builder snapshot is retained",
        {
          phase: work.phase,
          snapshotRef: work.snapshotRef,
        },
      );
    }
    return work;
  }

  async assertNoSyncWork(): Promise<void> {
    const work = await this.syncWork();
    if (work !== undefined)
      throw new OutcomeError(
        "BLOCKED",
        "Saved synchronization must finish before other builder operations",
        {
          phase: work.phase,
          snapshotRef: work.snapshotRef,
        },
      );
  }

  async hasSyncWork(): Promise<boolean> {
    return (await this.syncWork()) !== undefined;
  }

  private async saveSyncWork(
    baseSha: string,
    expected: { sha: string; branch: string },
    actor: { login: string; id: number },
    scope: SyncWorkScope,
  ): Promise<SyncWork> {
    await this.assertNoOperation();
    await this.assertNoSyncWork();
    const fingerprint = await this.worktreeFingerprint();
    const indexTree = await this.execute(["write-tree"]);
    const directory = await this.execute(["rev-parse", "--absolute-git-dir"]);
    const index = path.join(
      directory,
      `agent-pipeline-sync-index-${randomUUID()}`,
    );
    const withIndex = async (args: string[]) => {
      const result = await this.runner.run({
        command: "git",
        args,
        cwd: this.cwd,
        env: { GIT_INDEX_FILE: index },
        inheritEnv: ["PATH", "HOME", "LANG", "LC_ALL", "GIT_CONFIG_GLOBAL"],
        timeoutMs: 60_000,
      });
      if (result.exitCode !== 0 || result.timedOut || result.signal !== null)
        throw new OutcomeError(
          "GIT_FAILURE",
          "Could not snapshot builder work",
          {
            args,
            exitCode: result.exitCode,
            timedOut: result.timedOut,
            stderr: result.stderr.trim(),
          },
        );
      return result.stdout.trim();
    };
    let tree: string;
    try {
      await withIndex(["read-tree", indexTree]);
      await withIndex(["add", "--all", "--", "."]);
      tree = await withIndex(["write-tree"]);
    } finally {
      await rm(index, { force: true });
    }
    const identity = [
      "-c",
      `user.name=${actor.login}`,
      "-c",
      `user.email=${actor.id}+${actor.login}@users.noreply.github.com`,
    ];
    const indexed = await this.execute([
      ...identity,
      "commit-tree",
      indexTree,
      "-p",
      expected.sha,
      "-m",
      "Saved builder index before trusted-base synchronization",
    ]);
    // A stash-shaped snapshot includes untracked files in its worktree tree,
    // without touching the shared refs/stash or publishing builder edits.
    const snapshot = await this.execute([
      ...identity,
      "commit-tree",
      tree,
      "-p",
      expected.sha,
      "-p",
      indexed,
      "-m",
      "Saved builder work before trusted-base synchronization",
    ]);
    const snapshotRef = `refs/agent-pipeline/sync/${randomUUID()}`;
    await this.execute(["update-ref", snapshotRef, snapshot, "0".repeat(40)]);
    const work: SyncWork = {
      version: 1,
      issue: scope.issue,
      laneNonce: scope.laneNonce,
      branch: expected.branch,
      sha: expected.sha,
      beforeSha: expected.sha,
      baseSha,
      snapshot,
      snapshotRef,
      paths: await this.dirtyPaths(),
      conflicts: [],
      phase: "saved",
    };
    await this.writeSyncWork(work, true);
    if (
      (await this.worktreeFingerprint()) !== fingerprint ||
      (await this.execute(["write-tree"])) !== indexTree ||
      (await this.headSha()) !== expected.sha ||
      (await this.branch()) !== expected.branch
    )
      throw new OutcomeError(
        "STALE",
        "Builder work changed while being saved",
        { snapshotRef },
      );
    await this.execute(["read-tree", tree]);
    // read-tree leaves stat data empty; the guarded checkout needs a fresh index.
    await this.execute(["update-index", "--refresh"]);
    await this.execute(["read-tree", "-u", "-m", tree, expected.sha]);
    await this.assertClean();
    return work;
  }

  private async restoreSyncWork(work: SyncWork, exact = false) {
    if (exact) {
      await this.assertClean();
      await this.execute([
        "read-tree",
        "-u",
        "-m",
        work.beforeSha,
        `${work.snapshot}^{tree}`,
      ]);
      await this.execute(["read-tree", `${work.snapshot}^2^{tree}`]);
      await this.clearSyncWork();
      return {
        snapshotRef: work.snapshotRef,
        preservedPaths: work.paths,
        indexRestored: true,
      };
    }
    work.phase = "apply";
    await this.writeSyncWork(work);
    const apply = async (index: boolean) =>
      await this.runner.run({
        command: "git",
        args: ["stash", "apply", ...(index ? ["--index"] : []), work.snapshot],
        cwd: this.cwd,
        inheritEnv: ["PATH", "HOME", "LANG", "LC_ALL", "GIT_CONFIG_GLOBAL"],
        timeoutMs: 60_000,
      });
    let result = await apply(true);
    let indexRestored = true;
    // --index can fail before applying anything when only the saved staging
    // conflicts. Keep that index in the retained snapshot and restore the work.
    if (
      result.exitCode !== 0 &&
      !result.timedOut &&
      result.signal === null &&
      (await this.isClean())
    ) {
      indexRestored = false;
      result = await apply(false);
    }
    if (result.exitCode !== 0 || result.timedOut || result.signal !== null) {
      const conflicts = (
        await this.execute(["diff", "--name-only", "--diff-filter=U", "-z"])
      )
        .split("\0")
        .filter(Boolean)
        .sort();
      if (!result.timedOut && result.signal === null && conflicts.length > 0) {
        work.phase = "conflicted";
        work.conflicts = conflicts;
        work.paths = [
          ...new Set([...work.paths, ...(await this.dirtyPaths())]),
        ].sort();
        work.protectedFingerprint = await this.protectedWorkFingerprint(work);
        await this.writeSyncWork(work);
        throw this.syncConflict(work);
      }
      throw new OutcomeError(
        "BLOCKED",
        "Saved builder work could not be restored; its snapshot is retained",
        {
          snapshotRef: work.snapshotRef,
          exitCode: result.exitCode,
          timedOut: result.timedOut,
          stderr: result.stderr.trim(),
        },
      );
    }
    await this.clearSyncWork();
    return {
      snapshotRef: work.snapshotRef,
      preservedPaths: work.paths,
      indexRestored,
    };
  }

  async synchronizeTrustedBase(
    baseSha: string,
    expected: { sha: string; branch: string },
    actor: { login: string; id: number },
    scope: SyncWorkScope,
    keepConflicts = false,
  ): Promise<{
    sha: string;
    idempotent: boolean;
    snapshotRef?: string;
    preservedPaths?: string[];
    indexRestored?: boolean;
  }> {
    const pending = await this.pendingSyncWork(baseSha, expected, scope);
    if (pending !== undefined) throw this.syncConflict(pending);
    if (await this.isClean())
      return await this.mergeTrustedBase(
        baseSha,
        expected,
        actor,
        keepConflicts,
      );
    const work = await this.saveSyncWork(baseSha, expected, actor, scope);
    let merged: { sha: string; idempotent: boolean };
    try {
      merged = await this.mergeTrustedBase(
        baseSha,
        expected,
        actor,
        keepConflicts,
      );
    } catch (error) {
      if (!(error instanceof OutcomeError) || error.outcome.code !== "BLOCKED")
        throw error;
      const parsed = z
        .object({
          kept: z.boolean().optional(),
          restored: z.boolean().optional(),
          conflicts: z.array(z.string()).optional(),
        })
        .passthrough()
        .safeParse(error.outcome.data);
      if (!parsed.success) throw error;
      const data = parsed.data;
      if (
        data.kept === true &&
        data.conflicts !== undefined &&
        data.conflicts.length > 0
      ) {
        work.phase = "merge";
        work.conflicts = data.conflicts;
        await this.writeSyncWork(work);
        throw this.syncConflict(work);
      }
      if (data.restored === true) {
        await this.restoreSyncWork(work, true);
        throw new OutcomeError(
          "BLOCKED",
          "Base merge conflicted or failed; saved builder work is restored",
          {
            ...data,
            snapshotRef: work.snapshotRef,
            preservedPaths: work.paths,
          },
        );
      }
      throw error;
    }
    work.sha = merged.sha;
    return { ...merged, ...(await this.restoreSyncWork(work)) };
  }

  async continueSyncWork(
    baseSha: string,
    expected: { sha: string; branch: string },
    actor: { login: string; id: number },
    scope: SyncWorkScope,
  ): Promise<{
    sha: string;
    resolved: string[];
    snapshotRef?: string;
    preservedPaths?: string[];
    indexRestored?: boolean;
  }> {
    const work = await this.pendingSyncWork(baseSha, expected, scope);
    if (work === undefined)
      return await this.completeTrustedBaseMerge(baseSha, expected, actor);
    if (work.phase === "merge") {
      const merged = await this.completeTrustedBaseMerge(
        baseSha,
        expected,
        actor,
      );
      work.sha = merged.sha;
      return { ...merged, ...(await this.restoreSyncWork(work)) };
    }
    await this.assertNoOperation();
    const unmerged = (
      await this.execute(["diff", "--name-only", "--diff-filter=U", "-z"])
    )
      .split("\0")
      .filter(Boolean);
    if (unmerged.some((file) => !work.conflicts.includes(file)))
      throw new OutcomeError(
        "BLOCKED",
        "Unmerged paths differ from the saved conflicts",
        { unmerged },
      );
    const outside = (await this.dirtyPaths()).filter(
      (file) => !work.paths.includes(file),
    );
    if (outside.length > 0)
      throw new OutcomeError(
        "BLOCKED",
        "Conflict resolution may change only the preserved builder paths",
        { outside },
      );
    if (
      (await this.protectedWorkFingerprint(work)) !== work.protectedFingerprint
    )
      throw new OutcomeError(
        "BLOCKED",
        "Conflict resolution changed preserved non-conflicting builder work",
      );
    const root = await this.root();
    for (const file of work.conflicts) {
      try {
        const full = path.join(root, file);
        const stat = await lstat(full);
        if (
          stat.isFile() &&
          /^(?:<{7}|>{7})(?: |$)/m.test(await readFile(full, "utf8"))
        )
          throw new OutcomeError(
            "BLOCKED",
            "Conflict markers remain in the conflicted paths",
            { paths: [file] },
          );
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    await this.execute([
      "--literal-pathspecs",
      "add",
      "--all",
      "--",
      ...work.conflicts,
    ]);
    const remaining = await this.execute([
      "diff",
      "--name-only",
      "--diff-filter=U",
      "-z",
    ]);
    if (remaining !== "")
      throw new OutcomeError(
        "BLOCKED",
        "Unresolved builder synchronization conflicts remain",
      );
    await this.clearSyncWork();
    return {
      sha: work.sha,
      resolved: work.conflicts,
      preservedPaths: work.paths,
      snapshotRef: work.snapshotRef,
    };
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
    files: readonly string[],
  ): Promise<void> {
    const remote = `https://github.com/${repository}.git`;
    const args = ["push", "--porcelain", remote, `${sha}:refs/heads/${branch}`];
    const result = await this.runner.run({
      command: "git",
      args,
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
    if (result.timedOut || result.exitCode !== 0 || result.signal !== null) {
      const missingWorkflowScope =
        /\b(?:without|missing|lacks?|requires?)\s+(?:the\s+)?[`'"]?workflow[`'"]?\s+scope\b/i.test(
          result.stderr,
        );
      const workflowFiles = files.filter((file) =>
        file.startsWith(".github/workflows/"),
      );
      const message = result.timedOut
        ? "Git push timed out; branch publication is unknown"
        : missingWorkflowScope
          ? `Git push failed: the token lacks the workflow scope required to create or update workflow files${workflowFiles.length === 0 ? "" : `: ${workflowFiles.join(", ")}`}`
          : "Git push failed";
      throw new OutcomeError(
        result.timedOut ? "UNKNOWN" : "GIT_FAILURE",
        message,
        {
          args,
          exitCode: result.exitCode,
          stderr: result.stderr.trim(),
          timedOut: result.timedOut,
          signal: result.signal,
          ...(missingWorkflowScope ? { workflowFiles } : {}),
        },
      );
    }
    const published = await this.execute(
      ["ls-remote", "--exit-code", remote, `refs/heads/${branch}`],
      false,
      true,
    );
    if (published.split(/\s+/)[0] !== sha) {
      throw new OutcomeError(
        "GIT_FAILURE",
        "Branch publication could not be confirmed",
      );
    }
  }

  private async pinnedDiff(
    args: readonly string[],
    maxOutputBytes = 16 * 1024 * 1024,
  ): Promise<string> {
    const result = await this.runner.run({
      command: "git",
      args: [...PINNED_DIFF, ...args],
      cwd: this.cwd,
      inheritEnv: ["PATH", "HOME", "GIT_CONFIG_GLOBAL"],
      env: { GIT_ATTR_NOSYSTEM: "1", LC_ALL: "C" },
      timeoutMs: 60_000,
      maxOutputBytes,
    });
    if (result.timedOut)
      throw new OutcomeError("GIT_FAILURE", "Git range diff timed out");
    if (result.exitCode !== 0) {
      throw new OutcomeError("GIT_FAILURE", "Git range diff failed", {
        stderr: result.stderr.trim(),
      });
    }
    return result.stdout;
  }

  private async succeeds(args: readonly string[]): Promise<boolean> {
    const result = await this.runner.run({
      command: "git",
      args,
      cwd: this.cwd,
      inheritEnv: ["PATH", "HOME", "LANG", "LC_ALL", "GIT_CONFIG_GLOBAL"],
      timeoutMs: 30_000,
    });
    if (result.timedOut)
      throw new OutcomeError("GIT_FAILURE", "Git command timed out", { args });
    return result.exitCode === 0;
  }

  /**
   * Validates a commit range from local objects only: one linear run of
   * commits on a local branch, base strictly before head, head still on the
   * branch. Returns the branch tip.
   */
  async validateRange(
    branch: string,
    baseSha: string,
    headSha: string,
  ): Promise<string> {
    assertRangeSha(baseSha, "base");
    assertRangeSha(headSha, "head");
    if (
      branch.startsWith("-") ||
      !(await this.succeeds(["check-ref-format", `refs/heads/${branch}`]))
    ) {
      throw new OutcomeError("INVALID_INPUT", "Range branch name is invalid");
    }
    if (baseSha === headSha) {
      throw new OutcomeError(
        "INVALID_INPUT",
        "Range base and head must differ",
      );
    }
    const tip = await this.execute(
      ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}^{commit}`],
      true,
    );
    if (!/^[0-9a-f]{40}$/.test(tip)) {
      throw new OutcomeError(
        "NOT_FOUND",
        "Range branch does not exist locally",
        {
          branch,
        },
      );
    }
    for (const sha of [baseSha, headSha]) {
      if (!(await this.hasCommit(sha))) {
        throw new OutcomeError(
          "NOT_FOUND",
          "Range commit is not available locally",
          {
            sha,
          },
        );
      }
    }
    if (!(await this.isAncestor(baseSha, headSha))) {
      throw new OutcomeError(
        "INVALID_INPUT",
        "Range base is not an ancestor of its head",
      );
    }
    if (!(await this.isAncestor(headSha, tip))) {
      throw new OutcomeError("MOVED", "Range head is not on the branch", {
        branch,
        tip,
      });
    }
    const merges = await this.execute([
      "rev-list",
      "--min-parents=2",
      `${baseSha}..${headSha}`,
    ]);
    if (merges !== "") {
      throw new OutcomeError("BLOCKED", "Range contains merge commits", {
        merges: merges.split("\n").filter(Boolean),
      });
    }
    return tip;
  }

  async rangeContentDigest(baseSha: string, headSha: string): Promise<string> {
    assertRangeSha(baseSha, "base");
    assertRangeSha(headSha, "head");
    // The runner decodes stdout as UTF-8, which is lossy for other encodings
    // and would let two different byte sequences share a digest. The diff is
    // written to Git-owned state and hashed from its exact bytes instead.
    const file = await this.statePath("range-diff", `${randomUUID()}.patch`);
    try {
      // -U3 is passed only here: it implies patch output, which would
      // otherwise leak into the --numstat and --name-only listings.
      await this.pinnedDiff([
        "-U3",
        `--output=${file}`,
        baseSha,
        headSha,
        "--",
      ]);
      return rangeDigestFromDiff(await readFile(file));
    } finally {
      await rm(file, { force: true });
    }
  }

  async rangeFiles(baseSha: string, headSha: string): Promise<string[]> {
    assertRangeSha(baseSha, "base");
    assertRangeSha(headSha, "head");
    const output = await this.pinnedDiff([
      "--name-only",
      "-z",
      baseSha,
      headSha,
      "--",
    ]);
    return output.split("\0").filter(Boolean);
  }

  /** `undefined` when any entry is binary, which forces the full tier. */
  async rangeChangedLines(
    baseSha: string,
    headSha: string,
  ): Promise<number | undefined> {
    assertRangeSha(baseSha, "base");
    assertRangeSha(headSha, "head");
    const output = await this.pinnedDiff([
      "--numstat",
      "-z",
      baseSha,
      headSha,
      "--",
    ]);
    let total = 0;
    for (const entry of output.split("\0").filter(Boolean)) {
      const [added = "", deleted = ""] = entry.split("\t");
      if (!/^\d+$/.test(added) || !/^\d+$/.test(deleted)) return undefined;
      total += Number(added) + Number(deleted);
    }
    return total;
  }

  async rangeCommits(
    baseSha: string,
    headSha: string,
  ): Promise<Array<{ sha: string; subject: string }>> {
    assertRangeSha(baseSha, "base");
    assertRangeSha(headSha, "head");
    const output = await this.execute([
      "log",
      "-z",
      "--no-show-signature",
      "--reverse",
      "--format=%H%x1f%s",
      `${baseSha}..${headSha}`,
      "--",
    ]);
    return output
      .split("\0")
      .filter(Boolean)
      .map((entry) => {
        const [sha = "", subject = ""] = entry.trim().split("\x1f");
        return { sha, subject };
      });
  }

  /** `undefined` when the local branch does not exist. */
  async branchTip(branch: string): Promise<string | undefined> {
    if (
      branch.startsWith("-") ||
      !(await this.succeeds(["check-ref-format", `refs/heads/${branch}`]))
    ) {
      throw new OutcomeError("INVALID_INPUT", "Branch name is invalid");
    }
    const tip = await this.execute(
      ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}^{commit}`],
      true,
    );
    return /^[0-9a-f]{40}$/.test(tip) ? tip : undefined;
  }

  async mergeBase(first: string, second: string): Promise<string | undefined> {
    assertRangeSha(first, "base");
    assertRangeSha(second, "head");
    const base = await this.execute(["merge-base", first, second], true);
    return /^[0-9a-f]{40}$/.test(base) ? base : undefined;
  }

  async inspectRange(
    branch: string,
    baseSha: string,
    headSha: string,
  ): Promise<RangeInspection> {
    const tip = await this.validateRange(branch, baseSha, headSha);
    const contentDigest = await this.rangeContentDigest(baseSha, headSha);
    const files = await this.rangeFiles(baseSha, headSha);
    const changedLines = await this.rangeChangedLines(baseSha, headSha);
    const commits = await this.rangeCommits(baseSha, headSha);
    return { tip, files, changedLines, contentDigest, commits };
  }

  async prepareReview(
    repository: string,
    baseSha: string,
    headSha: string,
    objectSource: "github" | "local" = "github",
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
    const runOnce = async (args: string[], githubAuth: boolean) => {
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
        if (
          githubAuth &&
          (result.timedOut ||
            (result.signal === null && isTransientGitHubFailure(result.stderr)))
        ) {
          throw new OutcomeError("TRANSIENT", "Immutable review fetch failed", {
            detail: result.stderr.trim().slice(0, 2_000),
          });
        }
        throw new OutcomeError(
          "GIT_FAILURE",
          "Immutable review acquisition failed",
        );
      }
      return result.stdout;
    };
    const run = (args: string[], githubAuth = false) =>
      githubAuth
        ? retryTransient("GitHub review fetch", () => runOnce(args, true))
        : runOnce(args, false);
    await run(["init", "--bare", "--quiet", objects]);
    // A range is reviewed before it is pushed, so its objects come from the
    // local object store the builder and reviewer worktrees share.
    const source =
      objectSource === "local"
        ? await this.commonDirectory()
        : `https://github.com/${repository}.git`;
    for (const sha of [baseSha, headSha]) {
      await run(
        [
          "--git-dir",
          objects,
          "fetch",
          "--no-tags",
          "--no-write-fetch-head",
          source,
          sha,
        ],
        objectSource === "github",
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

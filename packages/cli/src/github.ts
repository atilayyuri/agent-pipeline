import { z } from "zod";
import { OutcomeError } from "./outcome.js";
import type { ProcessRunner } from "./process.js";
import { retryTransient } from "./transient-retry.js";
import { CI_STEP_LOG_BYTE_CAP, type CiStepLog } from "./ci-findings.js";
import { gitHubRateLimit, stripResponseHeaders } from "./rate-limit.js";

export function isTransientGitHubFailure(detail: string): boolean {
  if (gitHubRateLimit(detail) !== undefined) return false;
  if (
    /\b401\b|\b404\b|bad credentials|authentication failed|permission denied|unauthorized/i.test(
      detail,
    ) ||
    (/\b403\b|forbidden/i.test(detail) && !/rate limit/i.test(detail))
  )
    return false;
  return /timeout|timed out|deadline exceeded|temporar|502|503|504|connection reset|connection refused|no such host|network is unreachable|unexpected EOF|broken pipe|error connecting to/i.test(
    detail,
  );
}

const actorSchema = z.object({ login: z.string().min(1) }).passthrough();
// GitHub's pull request commits endpoint lists at most 250 commits, so a full
// page of 250 cannot prove the history reaches the reviewed head.
const maxPullRequestCommits = 250;

export type ReviewCommit = {
  sha: string;
  parents: string[];
  author: { name: string; email: string; login: string | null };
  committer: { name: string; email: string; login: string | null };
  subject: string;
};
const labelSchema = z.union([
  z.string(),
  z.object({ name: z.string().min(1) }).passthrough(),
  z
    .object({ node: z.object({ name: z.string().min(1) }).passthrough() })
    .passthrough(),
]);

const issueSchema = z
  .object({
    number: z.number().int().positive(),
    title: z.string(),
    body: z.string().nullable().default(""),
    state: z.string(),
    html_url: z.string().url().optional(),
    url: z.string().url().optional(),
    user: actorSchema.optional(),
    author: actorSchema.optional(),
    labels: z.array(labelSchema).default([]),
    pull_request: z.unknown().optional(),
  })
  .passthrough();

const pullRequestSchema = z
  .object({
    number: z.number().int().positive(),
    title: z.string(),
    body: z.string().nullable().default(""),
    state: z.string(),
    draft: z.boolean().optional(),
    isDraft: z.boolean().optional(),
    html_url: z.string().url().optional(),
    url: z.string().url().optional(),
    user: actorSchema.optional(),
    author: actorSchema.optional(),
    labels: z.array(labelSchema).default([]),
    head: z
      .object({ sha: z.string(), ref: z.string() })
      .passthrough()
      .optional(),
    base: z
      .object({ sha: z.string(), ref: z.string() })
      .passthrough()
      .optional(),
    headRefOid: z.string().optional(),
    baseRefOid: z.string().optional(),
    headRefName: z.string().optional(),
    baseRefName: z.string().optional(),
    reviewDecision: z.string().nullable().optional(),
    mergeStateStatus: z.string().nullable().optional(),
    changed_files: z.number().int().nonnegative().optional(),
    additions: z.number().int().nonnegative().optional(),
    deletions: z.number().int().nonnegative().optional(),
    merged_at: z.string().nullable().optional(),
    merge_commit_sha: z.string().nullable().optional(),
    auto_merge: z.unknown().nullable().optional(),
  })
  .passthrough();

const commentSchema = z
  .object({
    id: z.number().int().positive(),
    body: z.string(),
    created_at: z.string(),
    updated_at: z.string().optional(),
    user: actorSchema,
  })
  .passthrough();

const issueEventSchema = z
  .object({
    event: z.string(),
    created_at: z.string(),
    label: z.object({ name: z.string() }).passthrough().nullish(),
  })
  .passthrough();

const checkRunSchema = z
  .object({
    id: z.number().int().positive(),
    name: z.string().min(1),
    status: z.string(),
    conclusion: z.string().nullable(),
    details_url: z.string().nullable().optional(),
    completed_at: z.string().nullable().optional(),
  })
  .passthrough();

export interface GitHubIssue {
  number: number;
  title: string;
  body: string;
  state: string;
  author: string;
  labels: string[];
  url?: string;
}

export interface GitHubIssueResource extends GitHubIssue {
  isPullRequest: boolean;
}

export interface GitHubPullRequest extends GitHubIssue {
  isDraft: boolean;
  headSha: string;
  baseSha: string;
  headRef: string;
  baseRef: string;
  reviewDecision?: string | null;
  mergeStateStatus?: string | null;
  changedFiles?: number;
  additions?: number;
  deletions?: number;
  mergedAt?: string | null;
  mergeCommitSha?: string | null;
  autoMergeEnabled: boolean;
}

export interface GitHubComment {
  id: number;
  body: string;
  createdAt: string;
  updatedAt?: string;
  author: string;
}

export interface GitHubLabelEvent {
  action: "labeled" | "unlabeled";
  label: string;
  createdAt: string;
}

export interface GitHubCheck {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  runId?: number;
  completedAt?: string;
}

export interface GitHubReview {
  id: number;
  author: string;
  state: string;
  commitSha: string;
  submittedAt: string;
}

export interface CreateIssueRequest {
  title: string;
  body: string;
  labels: string[];
}

export interface GitHubWorkflowRun {
  id: number;
  headSha: string;
  status: string;
  conclusion: string | null;
  attempt?: number;
}

export interface GitHubDeployment {
  id: number;
  sha: string;
  environment: string;
  actor: string;
  artifactId: string;
}

export interface GitHubDeploymentStatus {
  id: number;
  state: string;
  environment: string;
  actor: string;
}

interface GitTreeEntry {
  path: string;
  mode: string;
  type: "blob" | "tree" | "commit";
  sha: string;
}

function labelsFrom(value: z.infer<typeof labelSchema>[]): string[] {
  return value.map((label): string => {
    if (typeof label === "string") return label;
    if ("name" in label && typeof label.name === "string") return label.name;
    return (label as { node: { name: string } }).node.name;
  });
}

function requireSha(value: string | undefined, field: string): string {
  if (value === undefined || !/^[0-9a-f]{40}$/.test(value)) {
    throw new OutcomeError("MALFORMED", `GitHub returned invalid ${field}`);
  }
  return value;
}

function runIdFromUrl(value: string | null | undefined): number | undefined {
  const match =
    value === undefined || value === null
      ? undefined
      : /\/actions\/runs\/(\d+)/.exec(value);
  return match === undefined || match === null ? undefined : Number(match[1]);
}

export class GitHubAdapter {
  constructor(
    private readonly runner: ProcessRunner,
    readonly repository: string,
    private readonly cwd: string,
  ) {
    if (!/^[^/\s]+\/[^/\s]+$/.test(repository)) {
      throw new OutcomeError(
        "INVALID_INPUT",
        "Repository must use owner/name format",
      );
    }
  }

  private async gh(args: readonly string[], input?: unknown): Promise<string> {
    return await retryTransient("GitHub read", () => this.ghOnce(args, input));
  }

  private async ghOnce(
    args: readonly string[],
    input?: unknown,
  ): Promise<string> {
    const result = await this.runner.run({
      command: "gh",
      githubAuth: true,
      githubRepository: this.repository,
      args: args[0] === "api" ? [...args, "--include"] : args,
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
        "NO_COLOR",
      ],
      ...(input === undefined ? {} : { input: JSON.stringify(input) }),
      timeoutMs: 60_000,
      maxOutputBytes: 8 * 1024 * 1024,
    });
    if (result.timedOut) {
      throw new OutcomeError(
        "TRANSIENT",
        "GitHub CLI request timed out",
        undefined,
        true,
      );
    }
    if (result.exitCode !== 0) {
      const detail = result.stderr.trim().slice(0, 2_000);
      const limit =
        result.signal === null
          ? gitHubRateLimit(detail, result.stdout)
          : undefined;
      if (limit !== undefined) {
        throw new OutcomeError(
          "RATE_LIMITED",
          "GitHub request was rate limited; wait before trying again",
          { operation: args[0], detail, ...limit },
        );
      }
      const unauthorized = /\b401\b|\b403\b|unauthorized|forbidden/i.test(
        detail,
      );
      const notFound = /\b404\b|not found/i.test(detail);
      const transient =
        result.signal === null && isTransientGitHubFailure(detail);
      throw new OutcomeError(
        transient
          ? "TRANSIENT"
          : unauthorized
            ? "UNAUTHORIZED"
            : notFound
              ? "NOT_FOUND"
              : "GITHUB_FAILURE",
        "GitHub CLI request failed",
        { operation: args[0], detail },
        transient,
      );
    }
    return (
      args[0] === "api" ? stripResponseHeaders(result.stdout) : result.stdout
    ).trim();
  }

  private async ghWrite(
    args: readonly string[],
    input?: unknown,
  ): Promise<string> {
    try {
      return await this.ghOnce(args, input);
    } catch (error) {
      if (error instanceof OutcomeError) {
        if (error.outcome.code === "RATE_LIMITED") throw error;
        throw new OutcomeError(
          "UNKNOWN",
          "GitHub mutation result is unknown and requires read-back",
          {
            operation: args.slice(0, 4),
            cause: error.outcome,
          },
        );
      }
      throw error;
    }
  }

  private parse<T>(schema: z.ZodType<T>, text: string, operation: string): T {
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      throw new OutcomeError(
        "MALFORMED",
        `GitHub returned non-JSON for ${operation}`,
      );
    }
    const parsed = schema.safeParse(value);
    if (!parsed.success) {
      throw new OutcomeError(
        "MALFORMED",
        `GitHub response failed validation for ${operation}`,
        {
          issues: parsed.error.issues,
        },
      );
    }
    return parsed.data;
  }

  async currentActor(): Promise<string> {
    const text = await this.gh(["api", "user"]);
    return this.parse(actorSchema, text, "current actor").login;
  }

  async currentActorIdentity(): Promise<{ login: string; id: number }> {
    const text = await this.gh(["api", "user"]);
    return this.parse(
      z
        .object({
          login: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/),
          id: z.number().int().positive(),
        })
        .passthrough(),
      text,
      "commit actor identity",
    );
  }

  async authStatus(): Promise<void> {
    await this.gh(["auth", "status"]);
  }

  async getIssue(number: number): Promise<GitHubIssue> {
    const text = await this.gh([
      "api",
      `repos/${this.repository}/issues/${number}`,
    ]);
    const issue = this.parse(issueSchema, text, "issue");
    if (issue.pull_request !== undefined) {
      throw new OutcomeError(
        "MALFORMED",
        `Expected issue ${number}, received a pull request`,
      );
    }

    const url = issue.html_url ?? issue.url;
    return {
      number: issue.number,
      title: issue.title,
      body: issue.body ?? "",
      state: issue.state,
      author: (issue.user ?? issue.author)?.login ?? "unknown",
      labels: labelsFrom(issue.labels),
      ...(url === undefined ? {} : { url }),
    };
  }

  async getIssueResource(number: number): Promise<GitHubIssueResource> {
    const text = await this.gh([
      "api",
      `repos/${this.repository}/issues/${number}`,
    ]);
    const issue = this.parse(issueSchema, text, "issue resource");
    const url = issue.html_url ?? issue.url;
    return {
      number: issue.number,
      title: issue.title,
      body: issue.body ?? "",
      state: issue.state,
      author: (issue.user ?? issue.author)?.login ?? "unknown",
      labels: labelsFrom(issue.labels),
      ...(url === undefined ? {} : { url }),
      isPullRequest: issue.pull_request !== undefined,
    };
  }

  async listOpenIssueResources(): Promise<GitHubIssueResource[]> {
    const text = await this.gh([
      "api",
      "--paginate",
      "--slurp",
      `repos/${this.repository}/issues?state=open&per_page=100`,
    ]);
    const pages = this.parse(
      z.array(z.array(issueSchema)),
      text,
      "open issue resources",
    );
    return pages.flat().map((issue) => {
      const url = issue.html_url ?? issue.url;
      return {
        number: issue.number,
        title: issue.title,
        body: issue.body ?? "",
        state: issue.state,
        author: (issue.user ?? issue.author)?.login ?? "unknown",
        labels: labelsFrom(issue.labels),
        ...(url === undefined ? {} : { url }),
        isPullRequest: issue.pull_request !== undefined,
      };
    });
  }

  async getPullRequest(number: number): Promise<GitHubPullRequest> {
    const text = await this.gh([
      "api",
      `repos/${this.repository}/pulls/${number}`,
    ]);
    const pr = this.parse(pullRequestSchema, text, "pull request");
    const headSha = requireSha(
      pr.head?.sha ?? pr.headRefOid,
      "pull request head SHA",
    );
    const baseSha = requireSha(
      pr.base?.sha ?? pr.baseRefOid,
      "pull request base SHA",
    );
    const url = pr.html_url ?? pr.url;
    return {
      number: pr.number,
      title: pr.title,
      body: pr.body ?? "",
      state: pr.state,
      author: (pr.user ?? pr.author)?.login ?? "unknown",
      labels: labelsFrom(pr.labels),
      ...(url === undefined ? {} : { url }),
      isDraft: pr.draft ?? pr.isDraft ?? false,
      headSha,
      baseSha,
      headRef: pr.head?.ref ?? pr.headRefName ?? "",
      baseRef: pr.base?.ref ?? pr.baseRefName ?? "",
      ...(pr.reviewDecision === undefined
        ? {}
        : { reviewDecision: pr.reviewDecision }),
      ...(pr.mergeStateStatus === undefined
        ? {}
        : { mergeStateStatus: pr.mergeStateStatus }),
      ...(pr.changed_files === undefined
        ? {}
        : { changedFiles: pr.changed_files }),
      ...(pr.additions === undefined ? {} : { additions: pr.additions }),
      ...(pr.deletions === undefined ? {} : { deletions: pr.deletions }),
      ...(pr.merged_at === undefined ? {} : { mergedAt: pr.merged_at }),
      ...(pr.merge_commit_sha === undefined
        ? {}
        : {
            mergeCommitSha:
              pr.merge_commit_sha === null
                ? null
                : requireSha(pr.merge_commit_sha, "merge commit SHA"),
          }),
      autoMergeEnabled: pr.auto_merge !== undefined && pr.auto_merge !== null,
    };
  }

  async listPullRequestFiles(
    number: number,
    baseSha?: string,
    headSha?: string,
  ): Promise<string[]> {
    const pr =
      baseSha === undefined || headSha === undefined
        ? await this.getPullRequest(number)
        : undefined;
    return await this.listChangedFilesComplete(
      baseSha ?? pr!.baseSha,
      headSha ?? pr!.headSha,
    );
  }

  async listPullRequests(
    state: "open" | "all" = "open",
  ): Promise<GitHubPullRequest[]> {
    const text = await this.gh([
      "api",
      "--paginate",
      "--slurp",
      `repos/${this.repository}/pulls?state=${state}&per_page=100`,
    ]);
    const pages = this.parse(
      z.array(z.array(pullRequestSchema)),
      text,
      "pull request list",
    );
    return pages.flat().map((pr) => ({
      number: pr.number,
      title: pr.title,
      body: pr.body ?? "",
      state: pr.state,
      author: (pr.user ?? pr.author)?.login ?? "unknown",
      labels: labelsFrom(pr.labels),
      isDraft: pr.draft ?? pr.isDraft ?? false,
      headSha: requireSha(pr.head?.sha ?? pr.headRefOid, "head SHA"),
      baseSha: requireSha(pr.base?.sha ?? pr.baseRefOid, "base SHA"),
      headRef: pr.head?.ref ?? pr.headRefName ?? "",
      baseRef: pr.base?.ref ?? pr.baseRefName ?? "",
      autoMergeEnabled: pr.auto_merge !== undefined && pr.auto_merge !== null,
      ...(pr.merged_at === undefined ? {} : { mergedAt: pr.merged_at }),
      ...(pr.merge_commit_sha === undefined
        ? {}
        : { mergeCommitSha: pr.merge_commit_sha }),
    }));
  }

  /**
   * Raw reads for the enforcement probe. They return parsed JSON rather than a
   * shaped type, and they let the adapter's own error mapping through, because
   * `classifyProbe` needs to tell a 403-by-plan from a 403-by-permission and
   * that distinction lives in the error, not in a success shape.
   */
  async branchProtectionRaw(branch: string): Promise<unknown> {
    const text = await this.gh([
      "api",
      `repos/${this.repository}/branches/${encodeURIComponent(branch)}/protection`,
    ]);
    return JSON.parse(text);
  }

  async rulesetsRaw(): Promise<unknown> {
    const text = await this.gh([
      "api",
      `repos/${this.repository}/rulesets?includes_parents=true`,
    ]);
    return JSON.parse(text);
  }

  async branchRulesRaw(branch: string): Promise<unknown> {
    const text = await this.gh([
      "api",
      "--paginate",
      "--slurp",
      `repos/${this.repository}/rules/branches/${encodeURIComponent(branch)}?per_page=100`,
    ]);
    return this.parse(
      z.array(z.array(z.unknown())),
      text,
      "effective branch rules",
    ).flat();
  }

  async isCommitAncestor(
    ancestor: string,
    descendant: string,
  ): Promise<boolean> {
    requireSha(ancestor, "ancestor SHA");
    requireSha(descendant, "descendant SHA");
    if (ancestor === descendant) return true;
    const text = await this.gh([
      "api",
      `repos/${this.repository}/compare/${ancestor}...${descendant}?per_page=1`,
    ]);
    const comparison = this.parse(
      z.object({ merge_base_commit: z.object({ sha: z.string() }) }),
      text,
      "commit ancestry",
    );
    return (
      requireSha(comparison.merge_base_commit.sha, "merge base SHA") ===
      ancestor
    );
  }

  async getDefaultBranch(): Promise<string> {
    const text = await this.gh(["api", `repos/${this.repository}`]);
    return this.parse(
      z.object({ default_branch: z.string().min(1) }).passthrough(),
      text,
      "repository",
    ).default_branch;
  }

  async resolveCommitSha(ref: string): Promise<string> {
    const text = await this.gh([
      "api",
      `repos/${this.repository}/commits/${encodeURIComponent(ref)}`,
    ]);
    return requireSha(
      this.parse(z.object({ sha: z.string() }).passthrough(), text, "commit")
        .sha,
      "commit SHA",
    );
  }

  private async commitTreeSha(commitSha: string): Promise<string> {
    requireSha(commitSha, "commit SHA");
    const text = await this.gh([
      "api",
      `repos/${this.repository}/git/commits/${commitSha}`,
    ]);
    return requireSha(
      this.parse(
        z
          .object({ tree: z.object({ sha: z.string() }).passthrough() })
          .passthrough(),
        text,
        "Git commit",
      ).tree.sha,
      "tree SHA",
    );
  }

  private async treeEntries(treeSha: string): Promise<GitTreeEntry[]> {
    requireSha(treeSha, "tree SHA");
    const text = await this.gh([
      "api",
      `repos/${this.repository}/git/trees/${treeSha}`,
    ]);
    const response = this.parse(
      z
        .object({
          truncated: z.boolean().default(false),
          tree: z.array(
            z
              .object({
                path: z.string().min(1),
                mode: z.string().min(1),
                type: z.enum(["blob", "tree", "commit"]),
                sha: z.string(),
              })
              .passthrough(),
          ),
        })
        .passthrough(),
      text,
      "Git tree",
    );
    if (response.truncated) {
      throw new OutcomeError(
        "BLOCKED",
        "GitHub truncated an immutable tree; review scope is unknown",
        { treeSha },
      );
    }
    return response.tree.map((entry) => ({
      path: entry.path,
      mode: entry.mode,
      type: entry.type,
      sha: requireSha(entry.sha, "tree entry SHA"),
    }));
  }

  async listChangedFilesComplete(
    baseCommitSha: string,
    headCommitSha: string,
  ): Promise<string[]> {
    requireSha(baseCommitSha, "base commit SHA");
    requireSha(headCommitSha, "head commit SHA");
    const [baseTree, headTree] = await Promise.all([
      this.commitTreeSha(baseCommitSha),
      this.commitTreeSha(headCommitSha),
    ]);
    const cache = new Map<string, GitTreeEntry[]>();
    let visitedEntries = 0;
    const entries = async (sha: string): Promise<GitTreeEntry[]> => {
      const cached = cache.get(sha);
      if (cached !== undefined) return cached;
      const loaded = await this.treeEntries(sha);
      visitedEntries += loaded.length;
      if (visitedEntries > 1_000_000) {
        throw new OutcomeError(
          "BLOCKED",
          "Immutable tree exceeds the deterministic traversal limit",
        );
      }
      cache.set(sha, loaded);
      return loaded;
    };
    const changed = new Set<string>();
    const collect = async (
      treeSha: string,
      prefix: string,
      depth: number,
    ): Promise<void> => {
      if (depth > 100) {
        throw new OutcomeError("MALFORMED", "Git tree depth exceeds 100");
      }
      for (const entry of await entries(treeSha)) {
        const filePath = prefix === "" ? entry.path : `${prefix}/${entry.path}`;
        if (entry.type === "tree") {
          await collect(entry.sha, filePath, depth + 1);
        } else {
          changed.add(filePath);
        }
      }
    };
    const compare = async (
      leftSha: string,
      rightSha: string,
      prefix: string,
      depth: number,
    ): Promise<void> => {
      if (leftSha === rightSha) return;
      if (depth > 100) {
        throw new OutcomeError("MALFORMED", "Git tree depth exceeds 100");
      }
      const [left, right] = await Promise.all([
        entries(leftSha),
        entries(rightSha),
      ]);
      const leftByName = new Map(left.map((entry) => [entry.path, entry]));
      const rightByName = new Map(right.map((entry) => [entry.path, entry]));
      const names = [
        ...new Set([...leftByName.keys(), ...rightByName.keys()]),
      ].sort();
      for (const name of names) {
        const before = leftByName.get(name);
        const after = rightByName.get(name);
        if (
          before !== undefined &&
          after !== undefined &&
          before.sha === after.sha &&
          before.type === after.type &&
          before.mode === after.mode
        ) {
          continue;
        }
        const filePath = prefix === "" ? name : `${prefix}/${name}`;
        if (before?.type === "tree" && after?.type === "tree") {
          await compare(before.sha, after.sha, filePath, depth + 1);
          continue;
        }
        if (before?.type === "tree")
          await collect(before.sha, filePath, depth + 1);
        else if (before !== undefined) changed.add(filePath);
        if (after?.type === "tree")
          await collect(after.sha, filePath, depth + 1);
        else if (after !== undefined) changed.add(filePath);
      }
    };
    await compare(baseTree, headTree, "", 0);
    return [...changed].sort();
  }

  async listRepositoryLabels(): Promise<string[]> {
    const text = await this.gh([
      "api",
      "--paginate",
      "--slurp",
      `repos/${this.repository}/labels?per_page=100`,
    ]);
    const pages = this.parse(
      z.array(z.array(z.object({ name: z.string().min(1) }).passthrough())),
      text,
      "repository labels",
    );
    return pages.flat().map((label) => label.name);
  }

  async listIssueComments(number: number): Promise<GitHubComment[]> {
    const text = await this.gh([
      "api",
      "--paginate",
      "--slurp",
      `repos/${this.repository}/issues/${number}/comments?per_page=100`,
    ]);
    const pages = this.parse(
      z.array(z.array(commentSchema)),
      text,
      "issue comments",
    );
    return pages.flat().map((comment) => ({
      id: comment.id,
      body: comment.body,
      createdAt: comment.created_at,
      ...(comment.updated_at === undefined
        ? {}
        : { updatedAt: comment.updated_at }),
      author: comment.user.login,
    }));
  }

  /** Label additions and removals on an issue, oldest first. */
  async listIssueLabelEvents(number: number): Promise<GitHubLabelEvent[]> {
    const text = await this.gh([
      "api",
      "--paginate",
      "--slurp",
      `repos/${this.repository}/issues/${number}/events?per_page=100`,
    ]);
    const pages = this.parse(
      z.array(z.array(issueEventSchema)),
      text,
      "issue events",
    );
    return pages.flat().flatMap((event) =>
      (event.event === "labeled" || event.event === "unlabeled") &&
      event.label != null
        ? [
            {
              action: event.event,
              label: event.label.name,
              createdAt: event.created_at,
            },
          ]
        : [],
    );
  }

  async listChecks(sha: string): Promise<GitHubCheck[]> {
    requireSha(sha, "check SHA");
    const text = await this.gh([
      "api",
      "--paginate",
      "--slurp",
      `repos/${this.repository}/commits/${sha}/check-runs?per_page=100`,
    ]);
    const response = this.parse(
      z.array(z.object({ check_runs: z.array(checkRunSchema) }).passthrough()),
      text,
      "check runs",
    );
    return response
      .flatMap((page) => page.check_runs)
      .map((check) => ({
        id: check.id,
        name: check.name,
        status: check.status,
        conclusion: check.conclusion,
        ...(check.completed_at === undefined || check.completed_at === null
          ? {}
          : { completedAt: check.completed_at }),
        ...(runIdFromUrl(check.details_url) === undefined
          ? {}
          : { runId: runIdFromUrl(check.details_url)! }),
      }));
  }

  async listPullRequestReviews(number: number): Promise<GitHubReview[]> {
    const text = await this.gh([
      "api",
      "--paginate",
      "--slurp",
      `repos/${this.repository}/pulls/${number}/reviews?per_page=100`,
    ]);
    const reviewSchema = z
      .object({
        id: z.number().int().positive(),
        user: actorSchema,
        state: z.string(),
        commit_id: z.string(),
        submitted_at: z.string().nullable(),
      })
      .passthrough();
    const pages = this.parse(
      z.array(z.array(reviewSchema)),
      text,
      "pull request reviews",
    );
    return pages.flat().map((review) => ({
      id: review.id,
      author: review.user.login,
      state: review.state,
      commitSha: requireSha(review.commit_id, "review commit SHA"),
      submittedAt: review.submitted_at ?? "",
    }));
  }

  async listDeployments(
    sha: string,
    environment: string,
  ): Promise<GitHubDeployment[]> {
    const text = await this.gh([
      "api",
      "--paginate",
      "--slurp",
      `repos/${this.repository}/deployments?sha=${requireSha(sha, "deployment SHA")}&environment=${encodeURIComponent(environment)}&per_page=100`,
    ]);
    const schema = z
      .object({
        id: z.number().int().positive(),
        sha: z.string(),
        environment: z.string().min(1),
        creator: actorSchema,
        payload: z
          .object({
            artifactId: z.string().regex(/^(?:[^\s]+@)?sha256:[0-9a-f]{64}$/),
          })
          .passthrough(),
      })
      .passthrough();
    const pages = this.parse(z.array(z.array(schema)), text, "deployments");
    return pages.flat().map((entry) => ({
      id: entry.id,
      sha: requireSha(entry.sha, "deployment SHA"),
      environment: entry.environment,
      actor: entry.creator.login,
      artifactId: entry.payload.artifactId,
    }));
  }

  async deploymentStatuses(id: number): Promise<GitHubDeploymentStatus[]> {
    const text = await this.gh([
      "api",
      "--paginate",
      "--slurp",
      `repos/${this.repository}/deployments/${id}/statuses?per_page=100`,
    ]);
    const schema = z
      .object({
        id: z.number().int().positive(),
        state: z.string(),
        environment: z.string().min(1),
        creator: actorSchema,
      })
      .passthrough();
    return this.parse(z.array(z.array(schema)), text, "deployment statuses")
      .flat()
      .map((entry) => ({
        id: entry.id,
        state: entry.state,
        environment: entry.environment,
        actor: entry.creator.login,
      }));
  }

  async listPullRequestCommitActors(number: number): Promise<string[]> {
    const text = await this.gh([
      "api",
      "--paginate",
      "--slurp",
      `repos/${this.repository}/pulls/${number}/commits?per_page=100`,
    ]);
    const pages = this.parse(
      z.array(
        z.array(
          z
            .object({
              author: actorSchema.nullable().optional(),
              committer: actorSchema.nullable().optional(),
            })
            .passthrough(),
        ),
      ),
      text,
      "pull request commits",
    );
    return [
      ...new Set(
        pages
          .flat()
          .flatMap((commit) => [commit.author?.login, commit.committer?.login])
          .filter((actor): actor is string => actor !== undefined),
      ),
    ];
  }

  async listPullRequestCommits(
    number: number,
    headSha: string,
  ): Promise<ReviewCommit[]> {
    const text = await this.gh([
      "api",
      "--paginate",
      "--slurp",
      `repos/${this.repository}/pulls/${number}/commits?per_page=100`,
    ]);
    const identity = z
      .object({ name: z.string(), email: z.string() })
      .passthrough();
    const pages = this.parse(
      z.array(
        z.array(
          z
            .object({
              sha: z.string().regex(/^[0-9a-f]{40}$/),
              parents: z.array(
                z
                  .object({ sha: z.string().regex(/^[0-9a-f]{40}$/) })
                  .passthrough(),
              ),
              commit: z
                .object({
                  author: identity,
                  committer: identity,
                  message: z.string(),
                })
                .passthrough(),
              author: actorSchema.nullable().optional(),
              committer: actorSchema.nullable().optional(),
            })
            .passthrough(),
        ),
      ),
      text,
      "pull request commits",
    );
    const commits = pages.flat();
    if (commits.length === 0 || commits.length >= maxPullRequestCommits) {
      throw new OutcomeError(
        "MALFORMED",
        "Pull request commit history is empty or exceeds the listable bound",
        { count: commits.length, max: maxPullRequestCommits - 1 },
      );
    }
    if (commits.at(-1)!.sha !== headSha) {
      throw new OutcomeError(
        "STALE",
        "Pull request commit history does not end at the reviewed head",
      );
    }
    return commits.map((commit) => ({
      sha: commit.sha,
      parents: commit.parents.map((parent) => parent.sha),
      author: {
        name: commit.commit.author.name,
        email: commit.commit.author.email,
        login: commit.author?.login ?? null,
      },
      committer: {
        name: commit.commit.committer.name,
        email: commit.commit.committer.email,
        login: commit.committer?.login ?? null,
      },
      subject: (commit.commit.message.split("\n", 1)[0] ?? "").slice(0, 200),
    }));
  }

  async assertPullRequestClosesIssue(
    number: number,
    issue: number,
  ): Promise<void> {
    const [owner, name] = this.repository.split("/");
    const query =
      "query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){closingIssuesReferences(first:2){nodes{number repository{nameWithOwner}} pageInfo{hasNextPage}}}}}";
    const text = await this.gh([
      "api",
      "graphql",
      "-f",
      `query=${query}`,
      "-F",
      `owner=${owner!}`,
      "-F",
      `name=${name!}`,
      "-F",
      `number=${number}`,
    ]);
    const response = this.parse(
      z.object({
        errors: z.array(z.never()).optional(),
        data: z.object({
          repository: z.object({
            pullRequest: z.object({
              closingIssuesReferences: z.object({
                nodes: z.array(
                  z.object({
                    number: z.number().int().positive(),
                    repository: z.object({ nameWithOwner: z.string().min(1) }),
                  }),
                ),
                pageInfo: z.object({ hasNextPage: z.boolean() }),
              }),
            }),
          }),
        }),
      }),
      text,
      "pull request closing issues",
    );
    const references =
      response.data.repository.pullRequest.closingIssuesReferences;
    if (
      references.pageInfo.hasNextPage ||
      references.nodes.length !== 1 ||
      references.nodes[0]!.number !== issue ||
      references.nodes[0]!.repository.nameWithOwner.toLowerCase() !==
        this.repository.toLowerCase()
    ) {
      throw new OutcomeError(
        "BLOCKED",
        "GitHub must confirm that the pull request closes exactly the bound issue",
        {
          issue,
          pr: number,
          closingIssues: references,
        },
      );
    }
  }

  async mergeQueueState(
    number: number,
  ): Promise<{ queued: boolean; position?: number }> {
    const [owner, name] = this.repository.split("/");
    const query =
      "query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){mergeQueueEntry{position}}}}";
    const text = await this.gh([
      "api",
      "graphql",
      "-f",
      `query=${query}`,
      "-F",
      `owner=${owner!}`,
      "-F",
      `name=${name!}`,
      "-F",
      `number=${number}`,
    ]);
    const response = this.parse(
      z.object({
        data: z.object({
          repository: z.object({
            pullRequest: z.object({
              mergeQueueEntry: z
                .object({ position: z.number().int().positive() })
                .nullable(),
            }),
          }),
        }),
      }),
      text,
      "merge queue state",
    );
    const entry = response.data.repository.pullRequest.mergeQueueEntry;
    return entry === null
      ? { queued: false }
      : { queued: true, position: entry.position };
  }

  async getFileAtRef(filePath: string, ref: string): Promise<string> {
    requireSha(ref, "content ref");
    if (
      filePath
        .split("/")
        .some((part) => part === "" || part === "." || part === "..") ||
      /[\\\0\r\n]/.test(filePath)
    ) {
      throw new OutcomeError(
        "INVALID_INPUT",
        "Content path must be repository-relative",
      );
    }
    const encodedPath = filePath.split("/").map(encodeURIComponent).join("/");
    const text = await this.gh([
      "api",
      `repos/${this.repository}/contents/${encodedPath}?ref=${ref}`,
    ]);
    const response = this.parse(
      z
        .object({
          type: z.literal("file"),
          encoding: z.literal("base64"),
          content: z.string(),
          sha: z.string(),
        })
        .passthrough(),
      text,
      "repository content",
    );
    const encoded = response.content.replace(/\s/g, "");
    if (
      encoded.length % 4 !== 0 ||
      !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(
        encoded,
      )
    ) {
      throw new OutcomeError(
        "MALFORMED",
        "GitHub returned invalid base64 repository content",
      );
    }
    return Buffer.from(encoded, "base64").toString("utf8");
  }

  async createIssue(request: CreateIssueRequest): Promise<GitHubIssue> {
    const text = await this.ghWrite(
      [
        "api",
        "--method",
        "POST",
        `repos/${this.repository}/issues`,
        "--input",
        "-",
      ],
      request,
    );
    const issue = this.parse(issueSchema, text, "create issue");
    const url = issue.html_url ?? issue.url;
    const created = {
      number: issue.number,
      title: issue.title,
      body: issue.body ?? "",
      state: issue.state,
      author: (issue.user ?? issue.author)?.login ?? "unknown",
      labels: labelsFrom(issue.labels),
      ...(url === undefined ? {} : { url }),
    };
    const readBack = await this.getIssue(created.number);
    if (
      readBack.title !== request.title ||
      readBack.body !== request.body ||
      !request.labels.every((label) => readBack.labels.includes(label))
    ) {
      throw new OutcomeError("UNKNOWN", "Created issue failed read-back");
    }
    return readBack;
  }

  async addIssueLabels(
    number: number,
    labels: readonly string[],
  ): Promise<void> {
    const unique = [...new Set(labels)];
    if (unique.length === 0) return;
    await this.ghWrite(
      [
        "api",
        "--method",
        "POST",
        `repos/${this.repository}/issues/${number}/labels`,
        "--input",
        "-",
      ],
      { labels: unique },
    );
    const readBack = await this.getIssue(number);
    if (!unique.every((label) => readBack.labels.includes(label))) {
      throw new OutcomeError("UNKNOWN", "Added labels failed read-back", {
        expected: unique,
        actual: readBack.labels,
      });
    }
  }

  async removeIssueLabel(number: number, label: string): Promise<void> {
    await this.ghWrite([
      "api",
      "--method",
      "DELETE",
      `repos/${this.repository}/issues/${number}/labels/${encodeURIComponent(label)}`,
    ]);
    const readBack = await this.getIssue(number);
    if (readBack.labels.includes(label)) {
      throw new OutcomeError("UNKNOWN", "Removed label failed read-back", {
        label,
      });
    }
  }

  async transitionStatusLabel(
    number: number,
    expectedLabels: readonly string[],
    next: string,
  ): Promise<GitHubIssue> {
    const before = await this.getIssue(number);
    const expectedStatuses = expectedLabels.filter((label) =>
      label.startsWith("status:"),
    );
    const currentStatuses = before.labels.filter((label) =>
      label.startsWith("status:"),
    );
    if (
      expectedStatuses.length !== currentStatuses.length ||
      !expectedStatuses.every((label) => currentStatuses.includes(label))
    ) {
      throw new OutcomeError(
        "STALE",
        "Issue status labels changed before mutation",
        {
          expected: expectedStatuses,
          actual: currentStatuses,
        },
      );
    }
    if (currentStatuses.length === 1 && currentStatuses[0] === next)
      return before;
    const labels = [
      ...before.labels.filter((label) => !label.startsWith("status:")),
      next,
    ];
    await this.ghWrite(
      [
        "api",
        "--method",
        "PUT",
        `repos/${this.repository}/issues/${number}/labels`,
        "--input",
        "-",
      ],
      { labels },
    );
    const after = await this.getIssue(number);
    const afterStatuses = after.labels.filter((label) =>
      label.startsWith("status:"),
    );
    if (afterStatuses.length !== 1 || afterStatuses[0] !== next) {
      throw new OutcomeError(
        "UNKNOWN",
        "Status transition read-back is ambiguous",
        {
          actual: afterStatuses,
        },
      );
    }
    return after;
  }

  async closeIssue(number: number): Promise<void> {
    await this.ghWrite(
      [
        "api",
        "--method",
        "PATCH",
        `repos/${this.repository}/issues/${number}`,
        "--input",
        "-",
      ],
      { state: "closed" },
    );
    if ((await this.getIssue(number)).state.toLowerCase() !== "closed") {
      throw new OutcomeError("UNKNOWN", "Issue close failed read-back");
    }
  }

  async updateComment(
    id: number,
    body: string,
    actor: string,
    expectedBody?: string,
  ): Promise<GitHubComment> {
    const current = this.parse(
      commentSchema,
      await this.gh(["api", `repos/${this.repository}/issues/comments/${id}`]),
      "comment",
    );
    if (current.user.login !== actor) {
      throw new OutcomeError(
        "UNAUTHORIZED",
        "Cannot replace another actor's artifact",
      );
    }
    if (expectedBody !== undefined && current.body !== expectedBody) {
      throw new OutcomeError("STALE", "Comment changed before replacement");
    }
    await this.ghWrite(
      [
        "api",
        "--method",
        "PATCH",
        `repos/${this.repository}/issues/comments/${id}`,
        "--input",
        "-",
      ],
      { body },
    );
    const readBack = this.parse(
      commentSchema,
      await this.gh(["api", `repos/${this.repository}/issues/comments/${id}`]),
      "comment read-back",
    );
    if (readBack.body !== body || readBack.user.login !== actor) {
      throw new OutcomeError("UNKNOWN", "Comment replacement failed read-back");
    }
    return {
      id: readBack.id,
      body: readBack.body,
      createdAt: readBack.created_at,
      ...(readBack.updated_at === undefined
        ? {}
        : { updatedAt: readBack.updated_at }),
      author: readBack.user.login,
    };
  }

  async postComment(number: number, body: string): Promise<GitHubComment> {
    const text = await this.ghWrite(
      [
        "api",
        "--method",
        "POST",
        `repos/${this.repository}/issues/${number}/comments`,
        "--input",
        "-",
      ],
      { body },
    );
    const created = this.parse(commentSchema, text, "created comment");
    const readBackText = await this.gh([
      "api",
      `repos/${this.repository}/issues/comments/${created.id}`,
    ]);
    const readBack = this.parse(
      commentSchema,
      readBackText,
      "comment read-back",
    );
    if (readBack.body !== body || readBack.user.login !== created.user.login) {
      throw new OutcomeError("UNKNOWN", "Comment failed read-back");
    }
    return {
      id: readBack.id,
      body: readBack.body,
      createdAt: readBack.created_at,
      ...(readBack.updated_at === undefined
        ? {}
        : { updatedAt: readBack.updated_at }),
      author: readBack.user.login,
    };
  }

  async createPullRequest(request: {
    head: string;
    base: string;
    title: string;
    body: string;
    draft?: boolean;
  }): Promise<GitHubPullRequest> {
    const args = [
      "pr",
      "create",
      "--repo",
      this.repository,
      "--head",
      request.head,
      "--base",
      request.base,
      "--title",
      request.title,
      "--body",
      request.body,
    ];
    if (request.draft) args.push("--draft");
    const url = await this.ghWrite(args);
    if (!/^https:\/\/github\.com\//.test(url)) {
      throw new OutcomeError(
        "MALFORMED",
        "GitHub returned invalid pull request URL",
      );
    }
    const match = /\/pull\/(\d+)$/.exec(url);
    if (match === null) {
      throw new OutcomeError("MALFORMED", "Pull request URL lacks a number");
    }
    const pr = await this.getPullRequest(Number(match[1]));
    if (
      pr.headRef !== request.head ||
      pr.baseRef !== request.base ||
      pr.title !== request.title ||
      pr.body !== request.body
    ) {
      throw new OutcomeError("UNKNOWN", "Pull request failed read-back");
    }
    return pr;
  }

  async getWorkflowRun(runId: number): Promise<GitHubWorkflowRun> {
    const text = await this.gh([
      "run",
      "view",
      String(runId),
      "--repo",
      this.repository,
      "--json",
      "databaseId,headSha,status,conclusion,attempt",
    ]);
    const run = this.parse(
      z.object({
        databaseId: z.number().int().positive(),
        headSha: z.string(),
        status: z.string(),
        conclusion: z.string().nullable(),
        attempt: z.number().int().positive(),
      }),
      text,
      "workflow execution",
    );
    if (run.databaseId !== runId)
      throw new OutcomeError("MALFORMED", "Workflow run identity mismatch");
    return {
      id: run.databaseId,
      headSha: requireSha(run.headSha, "workflow head SHA"),
      status: run.status,
      conclusion: run.conclusion,
      attempt: run.attempt,
    };
  }

  async failedWorkflowStepLogs(
    runId: number,
    expectedSha: string,
    expectedJobId: number,
  ): Promise<CiStepLog[]> {
    requireSha(expectedSha, "CI findings SHA");
    const run = await this.getWorkflowRun(runId);
    if (run.headSha !== expectedSha)
      throw new OutcomeError("STALE", "CI workflow head does not match the PR");
    if (run.status !== "completed")
      throw new OutcomeError(
        "GITHUB_FAILURE",
        "CI workflow is not completed; failing step logs are not yet available",
      );
    const stepSchema = z.object({
      name: z.string().min(1),
      number: z.number().int().positive(),
      status: z.string(),
      conclusion: z.string().nullable(),
    });
    const jobSchema = z.object({
      id: z.number().int().positive(),
      run_id: z.number().int().positive(),
      head_sha: z.string(),
      name: z.string().min(1),
      steps: z.array(stepSchema),
    });
    const pages = this.parse(
      z.array(z.object({ jobs: z.array(jobSchema) })),
      await this.gh([
        "api",
        "--paginate",
        "--slurp",
        `repos/${this.repository}/actions/runs/${runId}/attempts/${run.attempt!}/jobs?per_page=100`,
      ]),
      "CI workflow jobs",
    );
    const steps: CiStepLog[] = [];
    for (const job of pages.flatMap((page) => page.jobs)) {
      if (job.id !== expectedJobId) continue;
      if (job.run_id !== runId || job.head_sha !== expectedSha)
        throw new OutcomeError(
          "STALE",
          "CI job identity does not match the run",
        );
      const failedSteps = job.steps.filter(
        (step) =>
          step.status === "completed" &&
          step.conclusion !== null &&
          !["success", "skipped", "neutral"].includes(step.conclusion),
      );
      if (failedSteps.length === 0) continue;
      const output = await this.gh([
        "run",
        "view",
        String(runId),
        "--repo",
        this.repository,
        "--attempt",
        String(run.attempt!),
        "--job",
        String(job.id),
        "--log-failed",
      ]);
      for (const step of failedSteps) {
        const prefix = `${job.name}\t${step.name}\t`;
        const log = output
          .split("\n")
          .filter((line) => line.startsWith(prefix))
          .map((line) => line.slice(prefix.length))
          .join("\n");
        if (log.trim() === "")
          throw new OutcomeError(
            "GITHUB_FAILURE",
            `No readable log for failing step ${step.name} in job ${job.name}`,
          );
        const bytes = Buffer.from(log, "utf8");
        let start = Math.max(0, bytes.length - CI_STEP_LOG_BYTE_CAP);
        while (start < bytes.length && (bytes[start]! & 0xc0) === 0x80)
          start += 1;
        const nextLine = bytes.indexOf(0x0a, start);
        if (start > 0 && nextLine >= start && nextLine < bytes.length - 1)
          start = nextLine + 1;
        steps.push({
          jobId: job.id,
          jobName: job.name,
          stepNumber: step.number,
          stepName: step.name,
          log: bytes.subarray(start).toString("utf8"),
          truncated: start > 0,
        });
      }
    }
    if (steps.length === 0)
      throw new OutcomeError(
        "GITHUB_FAILURE",
        `Failing check job ${expectedJobId} has no readable failing step logs`,
      );
    const observed = await this.getWorkflowRun(runId);
    if (
      observed.headSha !== expectedSha ||
      observed.attempt !== run.attempt ||
      observed.status !== run.status
    )
      throw new OutcomeError("STALE", "CI workflow changed while reading logs");
    return steps;
  }

  async rerunWorkflow(
    runId: number,
    expectedSha: string,
    expectedAttempt: number,
  ): Promise<GitHubWorkflowRun> {
    const before = await this.getWorkflowRun(runId);
    if (before.headSha !== expectedSha)
      throw new OutcomeError("STALE", "Workflow head moved");
    if (before.attempt! > expectedAttempt) return before;
    if (before.attempt !== expectedAttempt || before.status !== "completed") {
      throw new OutcomeError(
        "BLOCKED",
        "Workflow execution is not eligible for this reserved retry",
      );
    }
    try {
      await this.ghWrite([
        "run",
        "rerun",
        String(runId),
        "--failed",
        "--repo",
        this.repository,
      ]);
    } catch (error) {
      if (!(error instanceof OutcomeError) || error.outcome.code !== "UNKNOWN")
        throw error;
      const recovered = await this.getWorkflowRun(runId);
      if (
        recovered.headSha === expectedSha &&
        recovered.attempt! > expectedAttempt
      )
        return recovered;
      throw error;
    }
    const after = await this.getWorkflowRun(runId);
    if (after.headSha !== expectedSha || after.attempt! <= expectedAttempt) {
      throw new OutcomeError(
        "UNKNOWN",
        "Workflow rerun has no confirmed new execution attempt",
      );
    }
    return after;
  }

  async mergeWithExpectedHead(
    number: number,
    strategy: "merge" | "squash" | "rebase",
    expectedHead: string,
    requireQueue: boolean,
  ): Promise<GitHubPullRequest> {
    const args = [
      "pr",
      "merge",
      String(number),
      "--repo",
      this.repository,
      "--auto",
      "--match-head-commit",
      requireSha(expectedHead, "merge head SHA"),
    ];
    if (!requireQueue) args.push(`--${strategy}`);
    try {
      await this.ghWrite(args);
    } catch (error) {
      if (error instanceof OutcomeError && error.outcome.code === "UNKNOWN") {
        const live = await this.getPullRequest(number);
        if (live.headSha !== expectedHead) {
          throw new OutcomeError(
            "STALE",
            "Pull request head changed before merge was accepted",
            { expected: expectedHead, actual: live.headSha },
          );
        }
        const merged =
          live.state.toLowerCase() === "closed" &&
          typeof live.mergedAt === "string";
        if (merged || live.autoMergeEnabled) return live;
        if (requireQueue && (await this.mergeQueueState(number)).queued) {
          return live;
        }
      }
      throw error;
    }
    return await this.getPullRequest(number);
  }

  async unresolvedConversationCount(number: number): Promise<number> {
    const [owner, name] = this.repository.split("/");
    const query =
      "query($owner:String!,$name:String!,$number:Int!,$endCursor:String){repository(owner:$owner,name:$name){pullRequest(number:$number){reviewThreads(first:100,after:$endCursor){nodes{isResolved}pageInfo{hasNextPage endCursor}}}}}";
    const text = await this.gh([
      "api",
      "graphql",
      "--paginate",
      "--slurp",
      "-f",
      `query=${query}`,
      "-F",
      `owner=${owner!}`,
      "-F",
      `name=${name!}`,
      "-F",
      `number=${number}`,
    ]);
    const pages = this.parse(
      z.array(
        z.object({
          data: z.object({
            repository: z.object({
              pullRequest: z.object({
                reviewThreads: z.object({
                  nodes: z.array(z.object({ isResolved: z.boolean() })),
                  pageInfo: z.object({
                    hasNextPage: z.boolean(),
                    endCursor: z.string().nullable(),
                  }),
                }),
              }),
            }),
          }),
        }),
      ),
      text,
      "review threads",
    );
    return pages
      .flatMap((page) => page.data.repository.pullRequest.reviewThreads.nodes)
      .filter((thread) => !thread.isResolved).length;
  }
}

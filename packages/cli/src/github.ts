import { z } from "zod";
import { OutcomeError } from "./outcome.js";
import type { ProcessRunner } from "./process.js";

const actorSchema = z.object({ login: z.string().min(1) }).passthrough();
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
    user: actorSchema,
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
  author: string;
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
    const result = await this.runner.run({
      command: "gh",
      args,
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
      const transient = /timeout|temporar|rate limit|502|503|504/i.test(detail);
      const unauthorized = /\b401\b|\b403\b|unauthorized|forbidden/i.test(
        detail,
      );
      const notFound = /\b404\b|not found/i.test(detail);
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
    return result.stdout.trim();
  }

  private async ghWrite(
    args: readonly string[],
    input?: unknown,
  ): Promise<string> {
    try {
      return await this.gh(args, input);
    } catch (error) {
      if (error instanceof OutcomeError) {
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
      author: comment.user.login,
    }));
  }

  async listChecks(sha: string): Promise<GitHubCheck[]> {
    requireSha(sha, "check SHA");
    const text = await this.gh([
      "api",
      `repos/${this.repository}/commits/${sha}/check-runs?per_page=100`,
    ]);
    const response = this.parse(
      z.object({ check_runs: z.array(checkRunSchema) }).passthrough(),
      text,
      "check runs",
    );
    return response.check_runs.map((check) => ({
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
    const text = await this.gh([
      "api",
      `repos/${this.repository}/contents/${filePath}?ref=${ref}`,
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
    for (const label of currentStatuses) {
      if (label !== next) await this.removeIssueLabel(number, label);
    }
    await this.addIssueLabels(number, [next]);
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

  async rerunWorkflow(
    runId: number,
    expectedSha: string,
  ): Promise<GitHubWorkflowRun> {
    await this.ghWrite([
      "run",
      "rerun",
      String(runId),
      "--failed",
      "--repo",
      this.repository,
    ]);
    const text = await this.gh([
      "run",
      "view",
      String(runId),
      "--repo",
      this.repository,
      "--json",
      "databaseId,headSha,status,conclusion",
    ]);
    const run = this.parse(
      z.object({
        databaseId: z.number().int().positive(),
        headSha: z.string(),
        status: z.string(),
        conclusion: z.string().nullable(),
      }),
      text,
      "workflow rerun read-back",
    );
    const headSha = requireSha(run.headSha, "workflow head SHA");
    if (headSha !== expectedSha) {
      throw new OutcomeError(
        "STALE",
        "Workflow rerun targets a different head",
        {
          expected: expectedSha,
          actual: headSha,
        },
      );
    }
    if (run.status === "completed" && run.conclusion !== null) {
      throw new OutcomeError(
        "UNKNOWN",
        "Workflow rerun did not enter a new observable execution state",
        { status: run.status, conclusion: run.conclusion },
      );
    }
    return {
      id: run.databaseId,
      headSha,
      status: run.status,
      conclusion: run.conclusion,
    };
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

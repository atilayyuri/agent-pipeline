#!/usr/bin/env node
import {
  appendFileSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

const file = path.join(process.env.HOME, "gh-state.json");
const state = JSON.parse(readFileSync(file, "utf8"));
const args = process.argv.slice(2);
const actor = state.actorsByToken?.[process.env.GH_TOKEN] ?? state.actor;
const git = (...argv) =>
  execFileSync("git", ["--git-dir", state.remote, ...argv], {
    encoding: "utf8",
  }).trim();
const save = () => {
  const next = `${file}.${process.pid}`;
  writeFileSync(next, JSON.stringify(state));
  renameSync(next, file);
};
const emit = (value) => process.stdout.write(JSON.stringify(value));
const option = (name) => args[args.indexOf(name) + 1];
const now = () => new Date().toISOString();
const prJson = (pr) => ({
  ...pr,
  base: { sha: pr.baseSha ?? state.baseSha, ref: "main" },
  head: { sha: pr.headSha, ref: pr.headRef ?? "feature" },
  user: { login: pr.author ?? "builder" },
  author: { login: pr.author ?? "builder" },
  changed_files: 1,
  additions: 1,
  deletions: 0,
  draft: pr.draft ?? false,
  labels: [],
});

if (args[0] === "auth" && args[1] === "git-credential") process.exit(0);
if (args[0] === "pr" && args[1] === "create") {
  const pr = {
    number: 7,
    title: option("--title"),
    body: option("--body"),
    state: "open",
    headRef: option("--head"),
    headSha: git("rev-parse", `refs/heads/${option("--head")}`),
  };
  state.prs["7"] = pr;
  save();
  process.stdout.write("https://github.com/owner/repo/pull/7\n");
  process.exit(0);
}
const endpoint = args.find((arg) => arg === "user" || arg.startsWith("repos/"));
const method = args.includes("--method") ? option("--method") : "GET";
const input = args.includes("--input")
  ? JSON.parse(readFileSync(0, "utf8") || "{}")
  : {};
appendFileSync(
  path.join(process.env.HOME, "gh-calls.jsonl"),
  `${JSON.stringify({ args, method, input })}\n`,
);
if (args[0] === "pr" && args[1] === "merge" && state.mergeOnEnqueue) {
  const pr = state.prs[args[2]];
  if (pr.headSha !== option("--match-head-commit")) process.exit(1);
  pr.state = "closed";
  pr.merged_at = now();
  pr.merge_commit_sha = pr.headSha;
  save();
} else if (args[0] === "api" && args[1] === "graphql") {
  const response = {
    data: {
      repository: {
        pullRequest: {
          reviewThreads: {
            nodes: [],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
          mergeQueueEntry: state.mergeQueueEntry ?? null,
          closingIssuesReferences: {
            nodes: state.closingIssues ?? [
              { number: 9, repository: { nameWithOwner: "owner/repo" } },
            ],
            pageInfo: { hasNextPage: state.moreClosingIssues ?? false },
          },
        },
      },
    },
  };
  emit(args.includes("--paginate") ? [response] : response);
} else if (endpoint === "user") emit({ login: actor, id: 12345 });
else if (endpoint === "repos/owner/repo") emit({ default_branch: "main" });
else if (endpoint?.startsWith("repos/owner/repo/compare/")) {
  const [base, head] = endpoint
    .split("/compare/")[1]
    .split("?")[0]
    .split("...");
  emit({ merge_base_commit: { sha: git("merge-base", base, head) } });
} else if (endpoint?.startsWith("repos/owner/repo/commits/")) {
  if (endpoint.includes("/check-runs"))
    emit([
      {
        check_runs: state.checksBySha?.[endpoint.split("/")[4]] ?? state.checks,
      },
    ]);
  else emit({ sha: git("rev-parse", endpoint.split("/").at(-1)) });
} else if (endpoint?.startsWith("repos/owner/repo/contents/")) {
  const [name, ref] = endpoint.split("/contents/")[1].split("?ref=");
  emit({
    type: "file",
    encoding: "base64",
    content: Buffer.from(git("show", `${ref}:${name}`)).toString("base64"),
    sha: git("rev-parse", `${ref}:${name}`),
  });
} else if (endpoint?.includes("/git/commits/")) {
  emit({
    tree: { sha: git("rev-parse", `${endpoint.split("/").at(-1)}^{tree}`) },
  });
} else if (endpoint?.includes("/git/trees/")) {
  const text = git("ls-tree", endpoint.split("/").at(-1));
  emit({
    truncated: false,
    tree: text
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const match = /^(\d+) (\w+) ([a-f0-9]+)\t(.+)$/.exec(line);
        return {
          mode: match[1],
          type: match[2],
          sha: match[3],
          path: match[4],
        };
      }),
  });
} else if (/\/issues\/comments\/\d+$/.test(endpoint ?? "")) {
  const id = Number(endpoint.split("/").at(-1));
  const comment = Object.values(state.comments)
    .flat()
    .find((entry) => entry.id === id);
  if (method === "PATCH" && comment !== undefined) {
    comment.body = input.body;
    comment.updated_at = now();
    save();
  }
  emit(comment);
} else if (/\/issues\/\d+\/comments/.test(endpoint ?? "")) {
  const number = /\/issues\/(\d+)/.exec(endpoint)[1];
  const comments = (state.comments[number] ??= []);
  if (method === "POST") {
    if (
      state.failVerification &&
      input.body.includes("agent-pipeline:verification:")
    ) {
      state.failVerification = false;
      save();
      process.stderr.write(
        "503 deliberately interrupted verification publication\n",
      );
      process.exit(1);
    }
    if (
      state.failEpicChildLink &&
      input.body.includes("agent-pipeline:epic-child:")
    ) {
      state.failEpicChildLink = false;
      save();
      process.stderr.write("503 deliberately interrupted epic-child link\n");
      process.exit(1);
    }
    const comment = {
      id: ++state.sequence,
      body: input.body,
      created_at: now(),
      updated_at: now(),
      user: { login: actor },
    };
    comments.push(comment);
    save();
    emit(comment);
  } else emit([comments]);
} else if (endpoint === "repos/owner/repo/issues" && method === "POST") {
  const number =
    Math.max(
      0,
      ...Object.keys(state.issues).map(Number),
      ...Object.keys(state.prs).map(Number),
    ) + 1;
  const issue = {
    number,
    title: input.title,
    body: input.body,
    state: "open",
    labels: input.labels ?? [],
    user: { login: actor },
  };
  state.issues[String(number)] = issue;
  save();
  emit(issue);
} else if (/\/issues\/\d+\/labels/.test(endpoint ?? "")) {
  const number = /\/issues\/(\d+)/.exec(endpoint)[1];
  const issue = state.issues[number];
  if (method === "PUT") issue.labels = input.labels;
  else if (method === "POST")
    issue.labels = [...new Set([...issue.labels, ...input.labels])];
  else if (method === "DELETE") {
    issue.labels = issue.labels.filter(
      (label) => label !== decodeURIComponent(endpoint.split("/").at(-1)),
    );
  }
  save();
  emit(issue.labels.map((name) => ({ name })));
} else if (/\/issues\/\d+$/.test(endpoint ?? "")) {
  const number = endpoint.split("/").at(-1);
  const pr = state.prs[number];
  emit(
    pr
      ? { ...prJson(pr), pull_request: {} }
      : { user: { login: "operator" }, ...state.issues[number] },
  );
} else if (endpoint?.includes("/issues?")) {
  const openOnly = endpoint.includes("state=open");
  emit([
    Object.values(state.issues)
      .filter((issue) => !openOnly || issue.state === "open")
      .map((issue) => ({
        user: { login: "operator" },
        ...issue,
      })),
  ]);
} else if (/\/pulls\/\d+\/reviews/.test(endpoint ?? "")) {
  emit([state.reviews ?? []]);
} else if (/\/pulls\/\d+\/commits/.test(endpoint ?? "")) {
  const pr = state.prs[endpoint.split("/")[4]];
  const log = git(
    "log",
    "--reverse",
    "--format=%H%x1f%P%x1f%an%x1f%ae%x1f%cn%x1f%ce%x1f%B%x1e",
    `${pr.baseSha ?? state.baseSha}..${pr.headSha}`,
  );
  emit([
    log
      .split("\x1e")
      .map((entry) => entry.trim())
      .filter(Boolean)
      .map((entry) => {
        const [sha, parents, an, ae, cn, ce, message] = entry.split("\x1f");
        return {
          sha,
          parents: parents.split(" ").map((parent) => ({ sha: parent })),
          commit: {
            author: { name: an, email: ae },
            committer: { name: cn, email: ce },
            message,
          },
          author: { login: pr.author ?? "builder" },
          committer: { login: pr.author ?? "builder" },
        };
      }),
  ]);
} else if (endpoint?.includes("/pulls?")) {
  emit([Object.values(state.prs).map(prJson)]);
} else if (endpoint?.includes("/rules/branches/")) {
  emit([state.branchRules ?? []]);
} else if (/\/pulls\/\d+$/.test(endpoint ?? "")) {
  emit(prJson(state.prs[endpoint.split("/").at(-1)]));
} else if (endpoint?.includes("/deployments?")) {
  emit([state.deployments ?? []]);
} else if (/\/deployments\/\d+\/statuses/.test(endpoint ?? "")) {
  emit([state.deploymentStatuses ?? []]);
} else {
  process.stderr.write(
    `Unhandled local gh fixture request: ${args.join(" ")}\n`,
  );
  process.exit(1);
}

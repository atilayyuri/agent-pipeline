import { chmod, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { configDigest } from "../src/config.js";
import { runRuntimeWorker } from "../src/runtime.js";
import { GitHubAdapter, type GitHubIssue } from "../src/github.js";
import type { TrustedPolicy } from "../src/policy.js";
import {
  hasRequiredReading,
  prepareRequiredReading,
  readingMatchesPolicy,
  readingMismatch,
  stageReading,
} from "../src/required-reading.js";
import {
  cleanup,
  result,
  RoutingRunner,
  testConfig,
  workspace,
} from "./helpers.js";

const roots: string[] = [];
const readOnlyDirectories: string[] = [];
const policySha = "a".repeat(40);
const specSha = "b".repeat(40);
const pinnedSha = "c".repeat(40);
const issue: GitHubIssue = {
  number: 137,
  title: "Build this",
  body: "The issue defines the work.",
  state: "open",
  author: "owner",
  labels: [],
};

afterEach(async () => {
  await Promise.all(
    readOnlyDirectories.splice(0).map((directory) => chmod(directory, 0o700)),
  );
  await Promise.all(roots.splice(0).map(cleanup));
});

async function fixture(body = issue.body, failure?: "source" | "file") {
  const root = await workspace("required-reading");
  roots.push(root);
  const config = testConfig({
    readFirst: ["AGENTS.md", ".github/copilot-instructions.md"],
    externalSpecifications: [
      {
        repository: "owner/spec",
        ref: "main",
        paths: ["AGENTS.md", "docs/STATUS.md"],
      },
    ],
  });
  const policy: TrustedPolicy = {
    repository: "owner/repo",
    refName: "main",
    commitSha: policySha,
    config,
    configDigest: configDigest(config),
  };
  const content = (text: string) =>
    result(
      JSON.stringify({
        type: "file",
        encoding: "base64",
        content: Buffer.from(text).toString("base64"),
        sha: "f".repeat(40),
      }),
    );
  const local = new RoutingRunner((request) => {
    const endpoint = request.args?.at(-1) ?? "";
    if (endpoint.includes("/contents/")) return content("repository rules");
    if (endpoint.includes("/comments?"))
      return result(
        JSON.stringify([
          [
            {
              id: 1,
              body: "First comment",
              created_at: "2026-10-16T00:00:00Z",
              user: { login: "owner" },
            },
          ],
          [
            {
              id: 2,
              body: "Second comment",
              created_at: "2026-10-16T01:00:00Z",
              user: { login: "owner" },
            },
          ],
        ]),
      );
    throw new Error(`Unexpected local request ${endpoint}`);
  });
  const external = new RoutingRunner((request) => {
    const endpoint = request.args?.at(-1) ?? "";
    if (failure === "source") return result("", 1, "Not Found");
    if (endpoint.includes("/commits/"))
      return result(
        JSON.stringify({
          sha: endpoint.endsWith(pinnedSha) ? pinnedSha : specSha,
        }),
      );
    if (endpoint.includes("/contents/"))
      return failure === "file" ? result("", 1, "missing file") : content("");
    throw new Error(`Unexpected external request ${endpoint}`);
  });
  const input = {
    policy,
    issue: { ...issue, body },
    github: new GitHubAdapter(local, "owner/repo", root),
    externalRunner: () => Promise.resolve(external),
    cwd: root,
    stageDirectory: root,
  };
  const prepare = async () => {
    const prepared = await prepareRequiredReading(input);
    readOnlyDirectories.push(path.join(root, "reading"));
    return prepared!;
  };
  return { root, policy, local, external, input, prepare };
}

describe("required reading snapshots", () => {
  it.each([
    ["claude", "builder"],
    ["claude", "reviewer"],
    ["copilot", "builder"],
    ["copilot", "reviewer"],
  ] as const)(
    "provides the ordered reading brief and only the reading directory to %s %s before launch",
    async (runtime, role) => {
      const f = await fixture();
      const runner = new RoutingRunner(async (request) => {
        const prompt =
          request.args?.[(request.args?.indexOf("-p") ?? -1) + 1] ?? "";
        expect(prompt).toContain(`owner/spec:docs/STATUS.md@${specSha}`);
        expect(prompt).toContain("--reading-digest");
        expect(
          await readFile(path.join(f.root, "reading", "manifest.json"), "utf8"),
        ).toContain(specSha);
        expect(request.args).toContain(path.join(f.root, "reading"));
        expect(request.env?.AGENT_PIPELINE_READING_DIRECTORY).toBe(
          path.join(f.root, "reading"),
        );
        if (runtime === "copilot")
          expect(request.args).toContain("--no-custom-instructions");
        return result();
      });
      await runRuntimeWorker(
        {
          runtime,
          role,
          issue: 137,
          cwd: f.root,
          laneNonce: "lane",
          stageDirectory: f.root,
          timeoutMs: 5_000,
        },
        {
          runner,
          bundleRoot: path.resolve("../.."),
          workerEnvironment: () => ({ PATH: process.env.PATH }),
          prepareReading: () => f.prepare(),
        },
      );
      expect(runner.requests).toHaveLength(1);
    },
  );

  it("does not start a worker if required reading cannot be prepared", async () => {
    const f = await fixture(undefined, "file");
    const runner = new RoutingRunner(() => result());
    await expect(
      runRuntimeWorker(
        {
          runtime: "claude",
          role: "builder",
          issue: 137,
          cwd: f.root,
          laneNonce: "lane",
          stageDirectory: f.root,
          timeoutMs: 5_000,
        },
        {
          runner,
          bundleRoot: path.resolve("../.."),
          workerEnvironment: () => ({ PATH: process.env.PATH }),
          prepareReading: () => prepareRequiredReading(f.input),
        },
      ),
    ).rejects.toMatchObject({ outcome: { code: "GITHUB_FAILURE" } });
    expect(runner.requests).toHaveLength(0);
  });

  it("resolves immutable sources, preserves ordered files and all comments, and acknowledges read-only bytes", async () => {
    const f = await fixture();
    const prepared = await f.prepare();
    expect(prepared.readingList.sources).toMatchObject([
      {
        kind: "repository",
        repository: "owner/repo",
        commitSha: policySha,
        files: [
          { path: "AGENTS.md" },
          { path: ".github/copilot-instructions.md" },
        ],
      },
      {
        kind: "external",
        repository: "owner/spec",
        commitSha: specSha,
        files: [{ path: "AGENTS.md" }, { path: "docs/STATUS.md" }],
      },
    ]);
    expect(
      f.external.requests.filter((request) =>
        request.args?.some((arg) => arg.includes("/commits/")),
      ),
    ).toHaveLength(1);
    expect(
      f.external.requests
        .filter((request) =>
          request.args?.some((arg) => arg.includes("/contents/")),
        )
        .every((request) => request.args?.some((arg) => arg.endsWith(specSha))),
    ).toBe(true);
    expect(
      f.external.requests.every(
        (request) =>
          request.githubAuth === true &&
          request.githubRepository === "owner/spec" &&
          !request.args?.includes("POST"),
      ),
    ).toBe(true);
    expect(
      (await stat(path.join(f.root, "reading", "1-0.txt"))).mode & 0o222,
    ).toBe(0);
    expect(
      await readFile(path.join(f.root, "reading", "1-0.txt"), "utf8"),
    ).toBe("");
    const snapshot = JSON.parse(
      await readFile(path.join(f.root, "reading", "issue.json"), "utf8"),
    ) as { comments: unknown[] };
    expect(snapshot.comments).toHaveLength(2);
    expect(prepared.instructions.indexOf("readFirst:")).toBeLessThan(
      prepared.instructions.indexOf("external:"),
    );
    expect(prepared.instructions.indexOf("external:")).toBeLessThan(
      prepared.instructions.indexOf("issue #137 with all comments"),
    );
    expect(prepared.instructions).toContain(
      "builder stops before writing code",
    );
    expect(prepared.instructions).toContain("reviewer returns request-changes");
    expect(prepared.instructions).toContain("file, section and commit");
    const environment = { AGENT_PIPELINE_STAGE_DIRECTORY: f.root };
    await expect(
      stageReading(environment, f.policy, f.input.issue, undefined, true),
    ).rejects.toMatchObject({ outcome: { code: "BLOCKED" } });
    await expect(
      stageReading(environment, f.policy, f.input.issue, prepared.digest, true),
    ).resolves.toEqual(prepared.readingList);
    expect(
      readingMismatch(prepared.readingList, prepared.readingList),
    ).toBeUndefined();
    expect(readingMismatch(undefined, prepared.readingList)).toContain("lacks");
    const changed = structuredClone(prepared.readingList);
    changed.sources[1]!.commitSha = pinnedSha;
    expect(readingMismatch(changed, prepared.readingList)).toContain("differ");
    expect(readingMatchesPolicy(changed, f.policy, f.input.issue)).toBe(true);
  });

  it("uses an issue's declared-source pin instead of a moving main ref", async () => {
    const f = await fixture(
      `<!-- agent-pipeline:specification-pin owner/spec@${pinnedSha} -->`,
    );
    const prepared = await f.prepare();
    expect(prepared.readingList.sources[1]!.commitSha).toBe(pinnedSha);
    expect(f.external.requests[0]!.args).toContain(
      `repos/owner/spec/commits/${pinnedSha}`,
    );
    const changed = structuredClone(prepared.readingList);
    changed.sources[1]!.commitSha = specSha;
    expect(readingMatchesPolicy(changed, f.policy, f.input.issue)).toBe(false);
  });

  it.each([
    "<!-- agent-pipeline:specification-pin owner/spec@short -->",
    `<!-- agent-pipeline:specification-pin other/spec@${pinnedSha} -->`,
    `<!-- agent-pipeline:specification-pin owner/spec@${pinnedSha} -->\n<!-- agent-pipeline:specification-pin owner/spec@${specSha} -->`,
  ])(
    "rejects malformed, undeclared and conflicting pins before any source read",
    async (body) => {
      const f = await fixture(body);
      await expect(prepareRequiredReading(f.input)).rejects.toMatchObject({
        outcome: { code: "INVALID_INPUT" },
      });
      expect(f.local.requests).toHaveLength(0);
      expect(f.external.requests).toHaveLength(0);
    },
  );

  it.each([
    ["source", "NOT_FOUND"],
    ["file", "GITHUB_FAILURE"],
  ] as const)(
    "fails closed on an unreadable external %s",
    async (failure, code) => {
      const f = await fixture(undefined, failure);
      await expect(prepareRequiredReading(f.input)).rejects.toMatchObject({
        outcome: { code },
      });
    },
  );

  it("rejects stale policy, changed issue, tampered files and missing snapshots", async () => {
    const f = await fixture();
    const prepared = await f.prepare();
    const environment = { AGENT_PIPELINE_STAGE_DIRECTORY: f.root };
    await expect(
      stageReading(
        environment,
        { ...f.policy, commitSha: specSha },
        f.input.issue,
      ),
    ).rejects.toMatchObject({ outcome: { code: "STALE" } });
    await expect(
      stageReading(environment, f.policy, {
        ...f.input.issue,
        body: "Changed",
      }),
    ).rejects.toMatchObject({ outcome: { code: "STALE" } });
    await expect(
      stageReading({}, f.policy, f.input.issue),
    ).rejects.toMatchObject({ outcome: { code: "BLOCKED" } });
    const file = path.join(f.root, "reading", "0-0.txt");
    await chmod(file, 0o600);
    await writeFile(file, "tampered");
    await expect(
      stageReading(environment, f.policy, f.input.issue, prepared.digest, true),
    ).rejects.toMatchObject({ outcome: { code: "STALE" } });
    await expect(
      stageReading(
        { AGENT_PIPELINE_STAGE_DIRECTORY: path.join(f.root, "missing") },
        f.policy,
        f.input.issue,
      ),
    ).rejects.toMatchObject({ outcome: { code: "MALFORMED" } });
  });

  it("does nothing, fetches nothing and adds no record for unconfigured repositories", async () => {
    const f = await fixture();
    const config = testConfig();
    expect(hasRequiredReading(config)).toBe(false);
    await expect(
      prepareRequiredReading({ ...f.input, policy: { ...f.policy, config } }),
    ).resolves.toBeUndefined();
    expect(f.local.requests).toHaveLength(0);
    expect(f.external.requests).toHaveLength(0);
    await expect(
      stageReading({}, { ...f.policy, config }, issue),
    ).resolves.toBeUndefined();
    expect(readingMismatch(undefined, undefined)).toBeUndefined();
  });

  it("encodes content path segments rather than allowing a path to change the API ref", async () => {
    const root = await workspace("reading-path");
    roots.push(root);
    await mkdir(path.join(root, "stage"));
    const runner = new RoutingRunner(() =>
      result(
        JSON.stringify({
          type: "file",
          encoding: "base64",
          content: "",
          sha: policySha,
        }),
      ),
    );
    const github = new GitHubAdapter(runner, "owner/spec", root);
    await github.getFileAtRef("docs/a ?ref=evil#.md", policySha);
    expect(runner.requests[0]!.args).toContain(
      `repos/owner/spec/contents/docs/a%20%3Fref%3Devil%23.md?ref=${policySha}`,
    );
    await expect(
      github.getFileAtRef("../outside", policySha),
    ).rejects.toMatchObject({ outcome: { code: "INVALID_INPUT" } });
  });
});

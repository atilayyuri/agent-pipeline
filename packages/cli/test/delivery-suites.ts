import { execFileSync, spawnSync } from "node:child_process";
import {
  chmod,
  mkdir,
  readdir,
  readFile,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  configToYaml,
  parseConfigText,
  type PipelineConfig,
} from "../src/config.js";
import { decodeArtifact, encodeArtifact } from "../src/artifacts.js";
import { classifyLane, phaseOf } from "../src/board.js";
import { cleanup, testConfig, workspace } from "./helpers.js";

const directories: string[] = [];
const readOnlyDirectories: string[] = [];
const bin = path.resolve("dist/bin.js");
const nonce = "11111111-1111-4111-8111-111111111111";
afterEach(async () => {
  await Promise.all(
    readOnlyDirectories.splice(0).map((directory) => chmod(directory, 0o700)),
  );
  await Promise.all(directories.splice(0).map(cleanup));
});

async function fixture(
  overrides: Partial<PipelineConfig> = {},
  entrypoint = bin,
  acquireClaim = true,
) {
  const root = await workspace("real-delivery");
  directories.push(root);
  const home = path.join(root, "home");
  const repo = path.join(root, "work");
  const remote = path.join(root, "remote.git");
  const tools = path.join(root, "bin");
  await Promise.all([home, repo, tools].map((directory) => mkdir(directory)));
  const configHome = path.join(home, "pipeline-config");
  await mkdir(configHome);
  await writeFile(
    path.join(configHome, "config.yml"),
    JSON.stringify({
      schemaVersion: 1,
      orchestrator: "human",
      credentials: {
        builder: { actor: "builder", tokenEnv: "BUILDER_FIXTURE_TOKEN" },
      },
    }),
  );
  const env = {
    PATH: `${tools}${path.delimiter}${process.env.PATH ?? ""}`,
    HOME: home,
    LANG: "C",
    GIT_CONFIG_GLOBAL: path.join(home, ".gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
    AGENT_PIPELINE_CONFIG_HOME: configHome,
    BUILDER_FIXTURE_TOKEN: "local-delivery-builder-fixture-secret",
  };
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: repo, env, encoding: "utf8" }).trim();
  git("init", "--bare", "--quiet", remote);
  git("init", "--quiet", "--initial-branch=main");
  git("config", "user.name", "Builder fixture");
  git("config", "user.email", "builder@example.invalid");
  const config = testConfig({
    commands: {
      test: {
        run: [process.execPath, "-e", "process.exit(0)"],
        required: true,
        timeoutSeconds: 30,
        when: "always",
        paths: ["**"],
      },
    },
    ...overrides,
  });
  await mkdir(path.join(repo, "src"));
  await writeFile(path.join(repo, ".agent-pipeline.yml"), configToYaml(config));
  await writeFile(path.join(repo, "src/main.txt"), "base\n");
  git("add", ".");
  git("commit", "--quiet", "-m", "base");
  const baseSha = git("rev-parse", "HEAD");
  git("remote", "add", "origin", "https://github.com/owner/repo.git");
  git("push", "--quiet", remote, "main");
  git("switch", "--quiet", "-c", "feature");
  await writeFile(
    path.join(tools, "gh"),
    await readFile(path.resolve("test/fixtures/local-gh.mjs")),
  );
  await chmod(path.join(tools, "gh"), 0o755);
  const statePath = path.join(home, "gh-state.json");
  const state = {
    remote,
    baseSha,
    actor: "builder",
    sequence: 0,
    calls: [],
    issues: {
      "9": {
        number: 9,
        title: "Change file",
        body: "Update main",
        state: "open",
        labels: ["status:ready-for-agent"],
      },
    },
    comments: {},
    prs: {},
    checks: [
      { id: 1, name: "test", status: "completed", conclusion: "success" },
    ],
  };
  await writeFile(statePath, JSON.stringify(state));
  const realGit = execFileSync("/usr/bin/which", ["git"], {
    encoding: "utf8",
  }).trim();
  await writeFile(
    path.join(tools, "git"),
    `#!/usr/bin/env node
import { appendFileSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
const args = process.argv.slice(2);
appendFileSync(path.join(process.env.HOME,'git-calls.jsonl'),JSON.stringify({
  args, scoped:process.env.GH_TOKEN==='local-delivery-builder-fixture-secret'
})+'\\n');
if (args.some(arg => ['fetch','push','ls-remote'].includes(arg))) {
  const state = JSON.parse(readFileSync(path.join(process.env.HOME,'gh-state.json'),'utf8'));
  for (let i=0;i<args.length;i++) {
    if (args[i]==='origin' || args[i]==='https://github.com/owner/repo.git') args[i]=state.remote;
  }
}
const result=spawnSync(${JSON.stringify(realGit)},args,{stdio:'inherit'});
process.exit(result.status ?? 1);
`,
  );
  await chmod(path.join(tools, "git"), 0o755);
  const update = async (values: Record<string, unknown>) => {
    const current = JSON.parse(await readFile(statePath, "utf8")) as Record<
      string,
      unknown
    >;
    await writeFile(statePath, JSON.stringify({ ...current, ...values }));
  };
  const runCli = (
    cwd: string,
    args: readonly string[],
    extraEnv: Record<string, string | undefined> = {},
    timeoutMs = 30_000,
  ) => {
    const result = spawnSync(process.execPath, [entrypoint, ...args], {
      cwd,
      env: { ...env, ...extraEnv },
      encoding: "utf8",
      timeout: timeoutMs,
    });
    if (result.error) throw result.error;
    try {
      return JSON.parse(result.stdout) as {
        ok: boolean;
        code: string;
        message: string;
        data: Record<string, unknown>;
      };
    } catch {
      throw new Error(
        `CLI returned ${result.status}: ${result.stdout}\n${result.stderr}`,
      );
    }
  };
  const cliAt = (cwd: string, ...args: string[]) => runCli(cwd, args);
  const cli = (...args: string[]) => cliAt(repo, ...args);
  if (acquireClaim) {
    const acquired = cli(
      "claim",
      "acquire",
      "--issue",
      "9",
      "--lane-nonce",
      nonce,
    );
    expect(acquired, JSON.stringify(acquired)).toMatchObject({ ok: true });
  }
  return {
    root,
    home,
    repo,
    remote,
    git,
    cli,
    cliAt,
    runCli,
    update,
    statePath,
    baseSha,
  };
}

async function advanceSiblingLane(
  f: Awaited<ReturnType<typeof fixture>>,
  conflict = false,
) {
  const otherNonce = "22222222-2222-4222-8222-222222222222";
  const other = path.join(f.root, "issue-10");
  const current = JSON.parse(await readFile(f.statePath, "utf8")) as {
    issues: Record<string, unknown>;
  };
  await f.update({
    issues: {
      ...current.issues,
      "10": {
        number: 10,
        title: "Sibling change",
        body: "Independent lane",
        state: "open",
        labels: ["status:ready-for-agent"],
      },
    },
  });
  f.git("worktree", "add", "--quiet", "-b", "sibling-lane", other, f.baseSha);
  expect(
    f.cliAt(
      other,
      "claim",
      "acquire",
      "--issue",
      "10",
      "--lane-nonce",
      otherNonce,
    ),
  ).toMatchObject({ ok: true });
  const file = conflict ? "src/main.txt" : "src/sibling.txt";
  await writeFile(path.join(other, file), "sibling implementation\n");
  expect(
    f.cliAt(
      other,
      "build",
      "commit",
      "--issue",
      "10",
      "--lane-nonce",
      otherNonce,
      "--paths",
      file,
      "--message",
      "Implement sibling lane",
    ),
  ).toMatchObject({ ok: true });
  expect(
    f.cliAt(
      other,
      "build",
      "push",
      "--issue",
      "10",
      "--lane-nonce",
      otherNonce,
    ),
  ).toMatchObject({ ok: true });
  const tree = f.git("-C", other, "rev-parse", "HEAD^{tree}");
  const mergedBase = f.git(
    "commit-tree",
    tree,
    "-p",
    f.baseSha,
    "-m",
    "Simulate sibling merge on GitHub",
  );
  f.git("push", "--quiet", f.remote, `${mergedBase}:refs/heads/main`);
  await f.update({ baseSha: mergedBase });
  return mergedBase;
}

async function mergeHooks(
  f: Awaited<ReturnType<typeof fixture>>,
  fail = false,
) {
  const directory = path.join(f.home, "merge-hooks");
  await mkdir(directory);
  for (const name of ["pre-merge-commit", "post-merge"]) {
    const file = path.join(directory, name);
    await writeFile(
      file,
      `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
import path from 'node:path';
appendFileSync(path.join(process.env.HOME,'merge-hooks.jsonl'),JSON.stringify({
  name:${JSON.stringify(name)},role:process.env.AGENT_PIPELINE_ROLE,
  tokenNames:Object.keys(process.env).filter(name=>/TOKEN|SECRET|API_KEY/.test(name))
})+'\\n');
${fail && name === "pre-merge-commit" ? "process.exit(1);" : ""}
`,
    );
    await chmod(file, 0o755);
  }
  f.git("config", "--global", "core.hooksPath", directory);
}

export function setupTests() {
  describe("real CLI local delivery: setup", () => {
    it("prepares a fresh worktree before validation and reuses matching setup", async () => {
      const setupArgv = [
        process.execPath,
        "-e",
        "require('node:fs').mkdirSync('node_modules',{recursive:true});require('node:fs').writeFileSync('node_modules/.prepared','ready')",
      ];
      const f = await fixture({
        commands: {
          test: {
            run: [
              process.execPath,
              "-e",
              "if (!require('node:fs').existsSync('node_modules/.prepared')) process.exit(1)",
            ],
            required: true,
            timeoutSeconds: 30,
            when: "always",
            paths: ["**"],
          },
        },
        worktreeSetup: {
          run: setupArgv,
          paths: [".gitignore"],
          timeoutSeconds: 30,
        },
      });
      await writeFile(path.join(f.repo, ".gitignore"), "node_modules/\n");
      f.git("add", ".gitignore");
      f.git("commit", "--quiet", "-m", "Ignore prepared dependencies");

      expect(
        f.cli("verify", "commands", "--issue", "9", "--lane-nonce", nonce),
      ).toMatchObject({
        code: "BLOCKED",
        message: `Worktree setup must complete before verification; run agent-pipeline build prepare --issue 9 --lane-nonce ${nonce} for the current head`,
      });
      expect(
        f.cli("build", "prepare", "--issue", "9", "--lane-nonce", nonce),
      ).toMatchObject({
        ok: true,
        data: { setup: { state: "completed", argv: setupArgv } },
      });
      expect(
        f.cli("verify", "commands", "--issue", "9", "--lane-nonce", nonce),
      ).toMatchObject({ ok: true });
      expect(
        f.cli("build", "prepare", "--issue", "9", "--lane-nonce", nonce),
      ).toMatchObject({ ok: true, data: { setup: { state: "reused" } } });
      await writeFile(
        path.join(f.repo, ".gitignore"),
        "node_modules/\n# changed\n",
      );
      expect(
        f.cli(
          "build",
          "commit",
          "--issue",
          "9",
          "--lane-nonce",
          nonce,
          "--paths",
          ".gitignore",
          "--message",
          "Change setup input",
        ),
      ).toMatchObject({ ok: true });
      expect(
        f.cli("verify", "commands", "--issue", "9", "--lane-nonce", nonce),
      ).toMatchObject({
        code: "BLOCKED",
        message: `Worktree setup must complete before verification; run agent-pipeline build prepare --issue 9 --lane-nonce ${nonce} for the current head`,
      });
    }, 30_000);

    it.each(["package.json", "packages/new/package.json"])(
      "refreshes setup after a guarded commit changes %s before verifying the exact new head",
      async (file) => {
        const preparedHead =
          "require('node:path').join(require('node:os').homedir(),'prepared-head')";
        const head =
          "require('node:child_process').execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim()";
        const setupArgv = [
          process.execPath,
          "-e",
          `require('node:fs').writeFileSync(${preparedHead},${head})`,
        ];
        const f = await fixture({
          worktreeSetup: {
            run: setupArgv,
            paths: ["package.json", "packages/*/package.json"],
            timeoutSeconds: 30,
          },
          commands: {
            test: {
              run: [
                process.execPath,
                "-e",
                `if(require('node:fs').readFileSync(${preparedHead},'utf8')!==${head})process.exit(1)`,
              ],
              required: true,
              timeoutSeconds: 30,
              when: "always",
              paths: ["**"],
            },
          },
        });
        await writeFile(
          path.join(f.repo, "package.json"),
          '{"version":"1.0.0"}\n',
        );
        f.git("add", "package.json");
        f.git("commit", "--quiet", "-m", "Add setup input");
        const scope = ["--issue", "9", "--lane-nonce", nonce];
        expect(f.cli("build", "sync", ...scope)).toMatchObject({ ok: true });
        expect(f.cli("build", "prepare", ...scope)).toMatchObject({
          ok: true,
          data: { setup: { state: "completed" } },
        });
        const previousHead = f.git("rev-parse", "HEAD");
        await mkdir(path.dirname(path.join(f.repo, file)), { recursive: true });
        await writeFile(path.join(f.repo, file), '{"version":"1.0.1"}\n');
        const committed = f.cli(
          "build",
          "commit",
          ...scope,
          "--paths",
          file,
          "--message",
          "Update setup input",
        );
        expect(committed).toMatchObject({ ok: true });
        expect(committed.data.sha).not.toBe(previousHead);
        expect(await readFile(path.join(f.home, "prepared-head"), "utf8")).toBe(
          previousHead,
        );
        expect(f.cli("build", "prepare", ...scope)).toMatchObject({
          ok: true,
          data: {
            sha: committed.data.sha,
            setup: { state: "completed", argv: setupArgv },
          },
        });
        expect(await readFile(path.join(f.home, "prepared-head"), "utf8")).toBe(
          committed.data.sha,
        );
        expect(f.cli("verify", "commands", ...scope)).toMatchObject({
          ok: true,
          data: { evidence: { sha: committed.data.sha } },
        });
      },
      30_000,
    );

    it("surfaces bounded setup diagnostics and keeps verification blocked", async () => {
      const f = await fixture({
        worktreeSetup: {
          run: [
            process.execPath,
            "-e",
            "process.stderr.write('x'.repeat(5000)+'registry unreachable');process.exit(7)",
          ],
          paths: ["**"],
          timeoutSeconds: 30,
        },
      });

      const failed = f.cli(
        "build",
        "prepare",
        "--issue",
        "9",
        "--lane-nonce",
        nonce,
      );
      expect(failed).toMatchObject({
        ok: false,
        code: "COMMAND_FAILED",
        data: { exitCode: 7, timedOut: false },
      });
      const stderrTail = String(failed.data.stderrTail);
      expect(stderrTail).toHaveLength(2_048);
      expect(stderrTail.endsWith("registry unreachable")).toBe(true);
      expect(
        f.cli("verify", "commands", "--issue", "9", "--lane-nonce", nonce),
      ).toMatchObject({ code: "BLOCKED" });
    }, 30_000);
  });
}

export function synchronizationTests() {
  describe("real CLI local delivery: synchronization", () => {
    it("delivers a PR when documentation lands on main between prepare and a dirty scoped commit", async () => {
      const f = await fixture();
      const scope = ["--issue", "9", "--lane-nonce", nonce];
      expect(f.cli("build", "prepare", ...scope)).toMatchObject({ ok: true });
      await writeFile(path.join(f.repo, "src/main.txt"), "implementation\n");
      f.git("add", "src/main.txt");
      await writeFile(
        path.join(f.repo, "src/new.txt"),
        "untracked implementation\n",
      );
      const other = path.join(f.root, "base-docs");
      f.git("worktree", "add", "--quiet", "--detach", other, f.baseSha);
      await mkdir(path.join(other, ".decisions"));
      await writeFile(
        path.join(other, ".decisions/0014-fixture.md"),
        "Trusted ruling\n",
      );
      await writeFile(path.join(other, "ROADMAP.md"), "Updated roadmap\n");
      f.git("-C", other, "add", ".");
      f.git(
        "-C",
        other,
        "commit",
        "--quiet",
        "-m",
        "Update trusted documentation",
      );
      const base = f.git("-C", other, "rev-parse", "HEAD");
      f.git("-C", other, "push", "--quiet", f.remote, "HEAD:main");
      await f.update({ baseSha: base });
      const committed = f.cli(
        "build",
        "commit",
        ...scope,
        "--paths",
        "src/main.txt,src/new.txt",
        "--message",
        "Implement issue after main moves",
      );
      expect(committed, JSON.stringify(committed)).toMatchObject({
        ok: true,
        data: {
          synchronization: {
            beforeSha: f.baseSha,
            policySha: base,
            idempotent: false,
            preservedPaths: ["src/main.txt", "src/new.txt"],
            indexRestored: true,
          },
        },
      });
      const sync = committed.data.synchronization as {
        sha: string;
        snapshotRef: string;
      };
      expect(f.git("show", `${sync.sha}:src/main.txt`)).toBe("base");
      expect(f.git("show", `${sync.snapshotRef}:src/new.txt`)).toBe(
        "untracked implementation",
      );
      expect(f.git("show", "HEAD:ROADMAP.md")).toBe("Updated roadmap");
      expect(f.git("merge-base", base, "HEAD")).toBe(base);
      expect(f.git("status", "--porcelain")).toBe("");
      expect(f.cli("build", "prepare", ...scope)).toMatchObject({ ok: true });
      const verified = f.cli("verify", "commands", ...scope);
      expect(verified).toMatchObject({
        ok: true,
        data: { evidence: { sha: committed.data.sha, policySha: base } },
      });
      expect(f.cli("build", "push", ...scope)).toMatchObject({ ok: true });
      expect(
        f.cli(
          "build",
          "open-pr",
          ...scope,
          "--evidence",
          String(verified.data.output),
          "--title",
          "fix: preserve work across a base merge",
          "--body",
          "Retains the implementation and trusted documentation.",
          "--deviations",
          "None.",
        ),
      ).toMatchObject({ ok: true });
      const state = JSON.parse(await readFile(f.statePath, "utf8")) as {
        prs: Record<string, { headSha: string; state: string }>;
      };
      expect(state.prs["7"]).toMatchObject({
        headSha: committed.data.sha,
        state: "open",
      });
    }, 90_000);

    it("keeps conflicting commit-time edits on the trusted base until guarded continuation resolves them", async () => {
      const f = await fixture();
      const scope = ["--issue", "9", "--lane-nonce", nonce];
      expect(f.cli("build", "prepare", ...scope)).toMatchObject({ ok: true });
      await writeFile(
        path.join(f.repo, "src/main.txt"),
        "builder implementation\n",
      );
      await writeFile(path.join(f.repo, "src/new.txt"), "retained new file\n");
      const base = await advanceSiblingLane(f, true);
      const blocked = f.cli(
        "build",
        "commit",
        ...scope,
        "--paths",
        "src/main.txt,src/new.txt",
        "--message",
        "Implement issue",
      );
      expect(blocked, JSON.stringify(blocked)).toMatchObject({
        ok: false,
        code: "BLOCKED",
        data: {
          syncWork: true,
          kept: true,
          restored: false,
          conflicts: ["src/main.txt"],
          policySha: base,
          untrustedContract: { title: "Change file" },
          reviewVerdicts: [],
        },
      });
      const merged = f.git("rev-parse", "HEAD");
      expect(f.git("merge-base", base, merged)).toBe(base);
      expect(f.git("show", "HEAD:src/main.txt")).toBe("sibling implementation");
      expect(await readFile(path.join(f.repo, "src/new.txt"), "utf8")).toBe(
        "retained new file\n",
      );
      expect(f.cli("build", "push", ...scope)).toMatchObject({ code: "DIRTY" });
      expect(f.cli("build", "sync", ...scope, "--continue")).toMatchObject({
        code: "BLOCKED",
        message: "Conflict markers remain in the conflicted paths",
      });
      await writeFile(
        path.join(f.repo, "src/main.txt"),
        "sibling implementation\nbuilder implementation\n",
      );
      expect(f.cli("build", "sync", ...scope, "--continue")).toMatchObject({
        ok: true,
        data: { sha: merged, resolved: ["src/main.txt"] },
      });
      expect(f.git("rev-parse", "HEAD")).toBe(merged);
      expect(
        f.cli(
          "build",
          "commit",
          ...scope,
          "--paths",
          "src/main.txt,src/new.txt",
          "--message",
          "Resolve and retain implementation",
        ),
      ).toMatchObject({ ok: true });
      expect(f.cli("build", "prepare", ...scope)).toMatchObject({ ok: true });
      expect(f.cli("verify", "commands", ...scope)).toMatchObject({ ok: true });
    }, 90_000);

    it("synchronizes an approved PR behind main and requires a fresh review on the published head", async () => {
      const f = await fixture();
      const scope = ["--issue", "9", "--lane-nonce", nonce];
      const repair = [...scope, "--pr", "7"];
      const readState = async () =>
        JSON.parse(await readFile(f.statePath, "utf8")) as {
          issues: Record<string, { labels: string[] }>;
          prs: Record<string, { headSha: string; baseSha?: string }>;
          comments: Record<string, Array<{ body: string }>>;
        };
      await writeFile(path.join(f.repo, "src/main.txt"), "implementation\n");
      const committed = f.cli(
        "build",
        "commit",
        ...scope,
        "--paths",
        "src/main.txt",
        "--message",
        "Implement issue",
      );
      expect(committed).toMatchObject({ ok: true });
      const verified = f.cli("verify", "commands", ...scope);
      expect(verified).toMatchObject({ ok: true });
      expect(f.cli("build", "push", ...scope)).toMatchObject({ ok: true });
      expect(
        f.cli(
          "build",
          "open-pr",
          ...scope,
          "--evidence",
          String(verified.data.output),
          "--title",
          "feat: change the file",
          "--body",
          "Implementation",
          "--deviations",
          "None.",
        ),
      ).toMatchObject({ ok: true });
      await f.update({ actor: "reviewer" });
      expect(
        f.cli(
          "review",
          "post",
          "--pr",
          "7",
          "--sha",
          String(committed.data.sha),
          "--namespace",
          "source",
          "--verdict",
          "approve",
          "--summary",
          "Approved before the sibling merge",
        ),
      ).toMatchObject({ ok: true });
      expect((await readState()).issues["9"]!.labels).toEqual([
        "status:ready-to-ship",
      ]);
      await f.update({ actor: "shipper" });
      expect(f.cli("ship", "check", "--pr", "7")).toMatchObject({ ok: true });
      await f.update({ actor: "builder" });
      for (const action of ["prepare", "push"]) {
        expect(f.cli("build", action, ...repair)).toMatchObject({
          ok: false,
          code: "BLOCKED",
        });
      }
      expect(f.cli("verify", "commands", ...repair)).toMatchObject({
        ok: false,
        code: "BLOCKED",
      });
      expect(f.cli("build", "sync", ...repair)).toMatchObject({
        ok: false,
        code: "BLOCKED",
      });
      const approved = await readState();
      approved.prs["7"]!.baseSha = f.baseSha;
      await f.update({ prs: approved.prs });
      const base = await advanceSiblingLane(f);
      expect(f.cli("operate", "next-state", "9")).toMatchObject({
        ok: true,
        data: {
          next: "builder",
          stop: null,
          blocked: { code: "STALE", data: { baseSha: base } },
        },
      });
      expect(f.cli("build", "sync", ...scope)).toMatchObject({
        ok: false,
        code: "BLOCKED",
      });
      await f.update({
        branchRules: [
          { type: "merge_queue" },
          {
            type: "required_status_checks",
            parameters: {
              strict_required_status_checks_policy: false,
              required_status_checks: [{ context: "test" }],
            },
          },
        ],
      });
      expect(f.cli("operate", "next-state", "9")).toMatchObject({
        ok: true,
        data: { next: "shipper", stop: null },
      });
      expect(f.cli("build", "sync", ...repair)).toMatchObject({
        ok: false,
        code: "BLOCKED",
      });
      await f.update({ branchRules: [], mergeQueueEntry: { position: 1 } });
      expect(f.cli("build", "sync", ...repair)).toMatchObject({
        ok: false,
        code: "BLOCKED",
      });
      await f.update({ mergeQueueEntry: null });
      await writeFile(
        path.join(f.repo, "src/main.txt"),
        "unreviewed changes\n",
      );
      expect(
        f.cli(
          "build",
          "commit",
          ...repair,
          "--paths",
          "src/main.txt",
          "--message",
          "Unreviewed changes",
        ),
      ).toMatchObject({ ok: false, code: "BLOCKED" });
      expect(f.cli("build", "sync", ...repair)).toMatchObject({
        ok: false,
        code: "DIRTY",
      });
      await writeFile(path.join(f.repo, "src/main.txt"), "implementation\n");
      expect((await readState()).issues["9"]!.labels).toEqual([
        "status:ready-to-ship",
      ]);
      const synced = f.cli("build", "sync", ...repair);
      expect(synced, JSON.stringify(synced)).toMatchObject({
        ok: true,
        data: {
          beforeSha: committed.data.sha,
          policySha: base,
          idempotent: false,
        },
      });
      const head = String(synced.data.sha);
      expect(
        f.git("rev-list", "--parents", "-n", "1", "HEAD").split(" "),
      ).toEqual([head, committed.data.sha, base]);
      expect(f.git("show", "HEAD:src/main.txt")).toBe("implementation");
      expect(f.git("show", "HEAD:src/sibling.txt")).toBe(
        "sibling implementation",
      );
      expect(f.cli("build", "prepare", ...repair)).toMatchObject({ ok: true });
      const fresh = f.cli("verify", "commands", ...repair);
      expect(fresh).toMatchObject({ ok: true });
      expect(f.cli("build", "push", ...repair)).toMatchObject({ ok: true });
      const pushed = await readState();
      pushed.prs["7"]!.headSha = head;
      pushed.prs["7"]!.baseSha = base;
      await f.update({ prs: pushed.prs });
      expect(
        f.cli(
          "verify",
          "write",
          "--pr",
          "7",
          "--evidence",
          String(fresh.data.output),
          "--lane-nonce",
          nonce,
        ),
      ).toMatchObject({ ok: true });
      const published = await readState();
      expect(published.issues["9"]!.labels).toEqual(["status:review"]);
      expect(
        published.comments["7"]!.map((comment) =>
          decodeArtifact(comment.body, "review-verdict"),
        ).filter((verdict) => verdict !== undefined),
      ).toEqual([
        expect.objectContaining({
          sha: committed.data.sha,
          verdict: "approve",
        }),
      ]);
      expect(f.cli("operate", "next-state", "9")).toMatchObject({
        ok: true,
        data: { next: "reviewer", stop: null },
      });
      await f.update({ actor: "shipper" });
      expect(f.cli("ship", "check", "--pr", "7")).toMatchObject({
        ok: false,
        code: "BLOCKED",
        data: { missingVerdicts: ["source"] },
      });
    }, 120_000);

    it("prepares repair findings and publishes disagreement evidence on a fresh head", async () => {
      const f = await fixture({
        worktreeSetup: {
          run: [process.execPath, "-e", "process.exit(0)"],
          paths: [".agent-pipeline.yml"],
          timeoutSeconds: 30,
        },
      });
      const scope = ["--issue", "9", "--lane-nonce", nonce];
      expect(f.cli("build", "prepare", ...scope)).toMatchObject({ ok: true });
      await writeFile(path.join(f.repo, "src/main.txt"), "implementation\n");
      const committed = f.cli(
        "build",
        "commit",
        ...scope,
        "--paths",
        "src/main.txt",
        "--message",
        "Implement issue",
      );
      expect(committed).toMatchObject({ ok: true });
      const verified = f.cli("verify", "commands", ...scope);
      expect(verified).toMatchObject({ ok: true });
      expect(f.cli("build", "push", ...scope)).toMatchObject({ ok: true });
      expect(
        f.cli(
          "build",
          "open-pr",
          ...scope,
          "--evidence",
          String(verified.data.output),
          "--title",
          "feat: change the file",
          "--body",
          "Implementation",
          "--deviations",
          "None.",
        ),
      ).toMatchObject({ ok: true });
      await f.update({ actor: "reviewer" });
      expect(
        f.cli(
          "review",
          "post",
          "--pr",
          "7",
          "--sha",
          String(committed.data.sha),
          "--namespace",
          "source",
          "--verdict",
          "request-changes",
          "--summary",
          "Document the existing behavior",
        ),
      ).toMatchObject({ ok: true });
      await f.update({ actor: "builder" });
      const prepared = f.cli("build", "prepare", ...scope, "--pr", "7");
      expect(prepared).toMatchObject({
        ok: true,
        data: {
          setup: { state: "reused" },
          reviewVerdicts: [
            {
              sha: committed.data.sha,
              policySha: f.baseSha,
              actor: "reviewer",
              namespace: "source",
              verdict: "request-changes",
              untrustedSummary: "Document the existing behavior",
            },
          ],
        },
      });
      await writeFile(
        path.join(f.repo, "src/main.txt"),
        "implementation\n# This behavior already satisfies the issue contract.\n",
      );
      const repaired = f.cli(
        "build",
        "commit",
        ...scope,
        "--pr",
        "7",
        "--paths",
        "src/main.txt",
        "--message",
        "Document evidence for the disputed finding",
      );
      expect(repaired).toMatchObject({ ok: true });
      const synchronized = f.cli("build", "sync", ...scope, "--pr", "7");
      expect(synchronized).toMatchObject({
        ok: true,
        data: {
          sha: repaired.data.sha,
          repair: {
            publishedHeadSha: committed.data.sha,
            localHeadSha: repaired.data.sha,
            state: "committed-unpushed",
            commits: [{ sha: repaired.data.sha }],
          },
        },
      });
      const divergent = f.git(
        "commit-tree",
        f.git("rev-parse", `${String(committed.data.sha)}^{tree}`),
        "-p",
        String(committed.data.sha),
        "-m",
        "Divergent published head",
      );
      const divergentState = JSON.parse(
        await readFile(f.statePath, "utf8"),
      ) as {
        prs: Record<string, { headSha: string }>;
      };
      divergentState.prs["7"]!.headSha = divergent;
      await f.update({ prs: divergentState.prs });
      for (const action of ["sync", "prepare"]) {
        expect(f.cli("build", action, ...scope, "--pr", "7")).toMatchObject({
          ok: false,
          code: "OPERATE_RECOVER_REQUIRED",
          data: {
            localHeadSha: repaired.data.sha,
            publishedHeadSha: divergent,
            recovery: {
              argv: ["agent-pipeline", "operate", "recover", "--issue", "9"],
            },
          },
        });
      }
      expect(f.git("rev-parse", "HEAD")).toBe(repaired.data.sha);
      expect(f.git("status", "--porcelain")).toBe("");
      divergentState.prs["7"]!.headSha = String(committed.data.sha);
      await f.update({ prs: divergentState.prs });
      const fresh = f.cli("verify", "commands", ...scope, "--pr", "7");
      expect(fresh).toMatchObject({ ok: true });
      expect(f.cli("build", "push", ...scope, "--pr", "7")).toMatchObject({
        ok: true,
      });
      const state = JSON.parse(await readFile(f.statePath, "utf8")) as {
        prs: Record<string, { headSha: string }>;
      };
      state.prs["7"]!.headSha = String(repaired.data.sha);
      await f.update({ prs: state.prs });
      const summary =
        "The finding is incorrect; src/main.txt documents the contract evidence.";
      expect(
        f.cli(
          "verify",
          "write",
          "--pr",
          "7",
          "--evidence",
          String(fresh.data.output),
          "--lane-nonce",
          nonce,
          "--summary",
          summary,
        ),
      ).toMatchObject({ ok: true });
      const published = JSON.parse(await readFile(f.statePath, "utf8")) as {
        comments: Record<string, Array<{ body: string }>>;
      };
      expect(published.comments["7"]!.at(-1)!.body).toContain(
        `Head: \`${String(repaired.data.sha)}\`\n\n${summary}`,
      );
      expect(f.cli("operate", "next-state", "7")).toMatchObject({
        ok: true,
        data: { next: "reviewer", stop: null },
      });
    }, 90_000);

    it("repairs a PR whose recorded base predates a trusted policy change on main", async () => {
      const f = await fixture();
      const scope = ["--issue", "9", "--lane-nonce", nonce];
      await writeFile(path.join(f.repo, "src/main.txt"), "implementation\n");
      const committed = f.cli(
        "build",
        "commit",
        ...scope,
        "--paths",
        "src/main.txt",
        "--message",
        "Implement issue",
      );
      expect(committed).toMatchObject({ ok: true });
      const verified = f.cli("verify", "commands", ...scope);
      expect(verified).toMatchObject({ ok: true });
      expect(f.cli("build", "push", ...scope)).toMatchObject({ ok: true });
      expect(
        f.cli(
          "build",
          "open-pr",
          ...scope,
          "--evidence",
          String(verified.data.output),
          "--title",
          "feat: change the file",
          "--body",
          "Implementation",
          "--deviations",
          "None.",
        ),
      ).toMatchObject({ ok: true });
      expect(f.cli("claim", "release", ...scope)).toMatchObject({ ok: true });
      await f.update({ actor: "reviewer" });
      expect(
        f.cli(
          "review",
          "post",
          "--pr",
          "7",
          "--sha",
          String(committed.data.sha),
          "--namespace",
          "source",
          "--verdict",
          "request-changes",
          "--summary",
          "Explain the change",
        ),
      ).toMatchObject({ ok: true });
      await f.update({ actor: "builder" });

      const current = parseConfigText(
        f.git("show", `${f.baseSha}:.agent-pipeline.yml`),
        "base policy",
      );
      const policyChange = path.join(f.root, "policy-change");
      f.git("worktree", "add", "--quiet", "--detach", policyChange, f.baseSha);
      await writeFile(
        path.join(policyChange, ".agent-pipeline.yml"),
        configToYaml({
          ...current,
          issuePolicy: { ...current.issuePolicy, claimTtlSeconds: 1_200 },
        }),
      );
      f.git("-C", policyChange, "commit", "--quiet", "-am", "Change policy");
      const movedBase = f.git("-C", policyChange, "rev-parse", "HEAD");
      f.git("-C", policyChange, "push", "--quiet", f.remote, "HEAD:main");
      const moved = JSON.parse(await readFile(f.statePath, "utf8")) as {
        prs: Record<string, { headSha: string; baseSha?: string }>;
      };
      moved.prs["7"]!.baseSha = f.baseSha;
      await f.update({ baseSha: movedBase, prs: moved.prs });

      const repair = [...scope, "--pr", "7"];
      const reacquired = f.cli("claim", "acquire", ...repair);
      expect(reacquired).toMatchObject({ ok: true });
      const claim = reacquired.data.claim as {
        createdAt: string;
        expiresAt: string;
      };
      expect(
        Date.parse(claim.expiresAt) - Date.parse(claim.createdAt),
      ).toBeGreaterThan(900_000);
      const synced = f.cli("build", "sync", ...repair);
      expect(synced, JSON.stringify(synced)).toMatchObject({
        ok: true,
        message: "Trusted base merged; fresh verification evidence is required",
        data: { policySha: movedBase },
      });
      expect(f.cli("claim", "renew", ...repair)).toMatchObject({ ok: true });
      expect(f.cli("build", "prepare", ...repair)).toMatchObject({
        ok: true,
        data: {
          policySha: movedBase,
          reviewVerdicts: [
            {
              sha: committed.data.sha,
              policySha: f.baseSha,
              verdict: "request-changes",
              untrustedSummary: "Explain the change",
            },
          ],
        },
      });
      await writeFile(
        path.join(f.repo, "src/main.txt"),
        "implementation\n# Explained.\n",
      );
      const repaired = f.cli(
        "build",
        "commit",
        ...repair,
        "--paths",
        "src/main.txt",
        "--message",
        "Explain the change",
      );
      expect(repaired).toMatchObject({ ok: true });
      const fresh = f.cli("verify", "commands", ...repair);
      expect(fresh).toMatchObject({ ok: true });
      expect(f.cli("build", "push", ...repair)).toMatchObject({ ok: true });

      const pushed = JSON.parse(await readFile(f.statePath, "utf8")) as {
        prs: Record<string, { headSha: string; baseSha?: string }>;
      };
      pushed.prs["7"]!.headSha = String(repaired.data.sha);
      pushed.prs["7"]!.baseSha = movedBase;
      await f.update({ prs: pushed.prs });
      expect(f.cli("claim", "renew", ...repair)).toMatchObject({ ok: true });
      const written = f.cli(
        "verify",
        "write",
        "--pr",
        "7",
        "--evidence",
        String(fresh.data.output),
        "--lane-nonce",
        nonce,
      );
      expect(written, JSON.stringify(written)).toMatchObject({ ok: true });
      expect(f.cli("claim", "release", ...repair)).toMatchObject({ ok: true });
      expect(f.cli("operate", "next-state", "7")).toMatchObject({
        ok: true,
        data: { next: "reviewer", stop: null },
      });
    }, 90_000);

    it("preserves ignored local files rather than overwriting them during base synchronization", async () => {
      const f = await fixture(
        {},
        path.resolve("test/fixtures/dispatch-main.mjs"),
      );
      await writeFile(path.join(f.repo, ".gitignore"), "src/sibling.txt\n");
      expect(
        f.cli(
          "build",
          "commit",
          "--issue",
          "9",
          "--lane-nonce",
          nonce,
          "--paths",
          ".gitignore",
          "--message",
          "Keep local fixture data untracked",
        ),
      ).toMatchObject({ ok: true });
      const before = f.git("rev-parse", "HEAD");
      await writeFile(
        path.join(f.repo, "src/sibling.txt"),
        "private local fixture data\n",
      );
      expect(f.git("status", "--porcelain")).toBe("");
      await advanceSiblingLane(f);
      expect(
        f.cli("build", "sync", "--issue", "9", "--lane-nonce", nonce),
      ).toMatchObject({
        code: "BLOCKED",
        data: { restored: true, beforeSha: before },
      });
      expect(await readFile(path.join(f.repo, "src/sibling.txt"), "utf8")).toBe(
        "private local fixture data\n",
      );
      expect(f.git("rev-parse", "HEAD")).toBe(before);
    }, 60_000);

    it("aborts only a conflicting base merge back to the proven clean branch", async () => {
      const f = await fixture(
        {},
        path.resolve("test/fixtures/dispatch-main.mjs"),
      );
      await writeFile(
        path.join(f.repo, "src/main.txt"),
        "remaining lane implementation\n",
      );
      expect(
        f.cli(
          "build",
          "commit",
          "--issue",
          "9",
          "--lane-nonce",
          nonce,
          "--paths",
          "src/main.txt",
          "--message",
          "Implement remaining lane",
        ),
      ).toMatchObject({ ok: true });
      const before = f.git("rev-parse", "HEAD");
      const base = await advanceSiblingLane(f, true);
      for (let attempt = 0; attempt < 2; attempt += 1) {
        expect(
          f.cli("build", "sync", "--issue", "9", "--lane-nonce", nonce),
        ).toMatchObject({
          code: "BLOCKED",
          data: {
            beforeSha: before,
            baseSha: base,
            restored: true,
            conflicts: ["src/main.txt"],
          },
        });
        expect(f.git("rev-parse", "HEAD")).toBe(before);
        expect(f.git("branch", "--show-current")).toBe("feature");
        expect(f.git("status", "--porcelain")).toBe("");
        expect(f.git("diff", "--cached")).toBe("");
        expect(await readFile(path.join(f.repo, "src/main.txt"), "utf8")).toBe(
          "remaining lane implementation\n",
        );
        expect(() =>
          f.git("rev-parse", "--verify", "--quiet", "MERGE_HEAD"),
        ).toThrow();
      }
      expect(f.git("rev-parse", "refs/heads/main")).toBe(f.baseSha);
      expect(
        f.git("ls-remote", f.remote, "refs/heads/main").split(/\s+/)[0],
      ).toBe(base);
    }, 90_000);

    it("recovers an aborted base conflict through guarded resolution and verifies both changes", async () => {
      const f = await fixture(
        {
          commands: {
            test: {
              run: [
                process.execPath,
                "-e",
                "require('node:assert/strict').equal(require('node:fs').readFileSync('src/main.txt','utf8'),'remaining lane implementation\\nsibling implementation\\n')",
              ],
              required: true,
              timeoutSeconds: 30,
              when: "always",
              paths: ["**"],
            },
          },
        },
        path.resolve("test/fixtures/dispatch-main.mjs"),
      );
      const scope = ["--issue", "9", "--lane-nonce", nonce];
      await writeFile(
        path.join(f.repo, "src/main.txt"),
        "remaining lane implementation\n",
      );
      expect(
        f.cli(
          "build",
          "commit",
          ...scope,
          "--paths",
          "src/main.txt",
          "--message",
          "Implement remaining lane",
        ),
      ).toMatchObject({ ok: true });
      const before = f.git("rev-parse", "HEAD");
      const base = await advanceSiblingLane(f, true);
      expect(
        f.cli("build", "sync", ...scope, "--keep-conflicts", "--continue"),
      ).toMatchObject({ code: "INVALID_INPUT" });
      expect(f.cli("build", "sync", ...scope, "--continue")).toMatchObject({
        code: "BLOCKED",
        message: "No kept trusted-base merge is in progress",
      });
      expect(f.cli("build", "sync", ...scope)).toMatchObject({
        ok: false,
        code: "BLOCKED",
        data: {
          beforeSha: before,
          baseSha: base,
          restored: true,
          conflicts: ["src/main.txt"],
          remedy:
            "Run `build sync --keep-conflicts` to resolve the conflict in place, then `build sync --continue`",
        },
      });
      expect(f.git("rev-parse", "HEAD")).toBe(before);
      expect(f.git("status", "--porcelain")).toBe("");
      expect(await readFile(path.join(f.repo, "src/main.txt"), "utf8")).toBe(
        "remaining lane implementation\n",
      );
      expect(
        f.cli("build", "sync", ...scope, "--keep-conflicts"),
      ).toMatchObject({
        code: "BLOCKED",
        message: "Base merge conflicted; the merge is kept for resolution",
        data: {
          beforeSha: before,
          baseSha: base,
          restored: false,
          kept: true,
          conflicts: ["src/main.txt"],
        },
      });
      expect(f.git("rev-parse", "MERGE_HEAD")).toBe(base);
      expect(f.git("rev-parse", "HEAD")).toBe(before);
      expect(f.cli("build", "push", ...scope)).toMatchObject({
        code: "DIRTY",
      });
      expect(f.cli("build", "sync", ...scope, "--continue")).toMatchObject({
        code: "BLOCKED",
        message: "Conflict markers remain in the conflicted paths",
        data: { paths: ["src/main.txt"] },
      });
      f.git("add", "src/main.txt");
      expect(f.cli("build", "sync", ...scope, "--continue")).toMatchObject({
        code: "BLOCKED",
        message: "Conflict markers remain in the conflicted paths",
        data: { paths: ["src/main.txt"] },
      });
      expect(f.git("rev-parse", "HEAD")).toBe(before);
      await writeFile(
        path.join(f.repo, "src/main.txt"),
        "remaining lane implementation\nsibling implementation\n",
      );
      await writeFile(path.join(f.repo, "src/extra.txt"), "unrelated\n");
      expect(f.cli("build", "sync", ...scope, "--continue")).toMatchObject({
        code: "BLOCKED",
        message: "Conflict resolution may change only the conflicted paths",
        data: { untracked: ["src/extra.txt"], unstaged: [] },
      });
      f.git("add", "src/extra.txt");
      expect(f.cli("build", "sync", ...scope, "--continue")).toMatchObject({
        code: "BLOCKED",
        message: "Conflict resolution may change only the conflicted paths",
        data: { outside: ["src/extra.txt"], conflicts: ["src/main.txt"] },
      });
      f.git("rm", "--quiet", "--cached", "src/extra.txt");
      await rm(path.join(f.repo, "src/extra.txt"));
      const completed = f.cli("build", "sync", ...scope, "--continue");
      expect(completed).toMatchObject({
        ok: true,
        message:
          "Conflicted trusted-base merge completed; fresh verification evidence is required",
        data: {
          beforeSha: before,
          policySha: base,
          resolved: ["src/main.txt"],
        },
      });
      const merged = String(completed.data.sha);
      expect(f.git("rev-parse", "HEAD")).toBe(merged);
      expect(f.git("rev-list", "--parents", "-n", "1", merged)).toBe(
        `${merged} ${before} ${base}`,
      );
      expect(f.git("log", "-1", "--format=%ae %ce", merged)).toBe(
        "12345+builder@users.noreply.github.com 12345+builder@users.noreply.github.com",
      );
      const message = f.git("log", "-1", "--format=%B", merged);
      expect(message).toContain(
        `Merge trusted base ${base}\n\nResolved conflicts:\n  src/main.txt\n\nAgent-pipeline-sync: `,
      );
      expect(f.git("status", "--porcelain")).toBe("");
      expect(() =>
        f.git("rev-parse", "--verify", "--quiet", "MERGE_HEAD"),
      ).toThrow();
      expect(f.cli("build", "prepare", ...scope)).toMatchObject({ ok: true });
      const verified = f.cli("verify", "commands", ...scope);
      expect(verified, JSON.stringify(verified)).toMatchObject({
        ok: true,
        code: "OK",
        data: {
          evidence: { sha: merged, policySha: base },
        },
      });
      expect(f.cli("build", "push", ...scope)).toMatchObject({ ok: true });
    }, 90_000);
  });
}

export function managedDeliveryTests() {
  describe("real CLI local delivery: managed stages", () => {
    it("refuses to publish commits that the builder identity did not author and commit", async () => {
      const f = await fixture();
      const scope = ["--issue", "9", "--lane-nonce", nonce];
      await writeFile(path.join(f.repo, "src/main.txt"), "operator edit\n");
      f.git("commit", "--quiet", "-am", "Operator edit");
      const foreign = f.git("rev-parse", "HEAD");
      expect(f.cli("build", "push", ...scope)).toMatchObject({
        code: "BLOCKED",
        message:
          "Branch contains commits not authored and committed by the builder identity",
        data: {
          commits: [
            {
              sha: foreign,
              author: "builder@example.invalid",
              committer: "builder@example.invalid",
            },
          ],
        },
      });
      expect(
        f.git("ls-remote", f.remote, "refs/heads/feature").split(/\s+/)[0] ??
          "",
      ).toBe("");
    }, 30_000);

    it("lets a human approver park an in-flight issue and return it to the agents", async () => {
      const f = await fixture({}, undefined, false);
      const state = JSON.parse(await readFile(f.statePath, "utf8")) as {
        issues: Record<string, { labels: string[] }>;
      };
      state.issues["9"]!.labels = ["status:review"];
      await f.update({ issues: state.issues, actor: "builder" });
      expect(
        f.cli("triage", "approve", "--issue", "9", "--state", "parked"),
      ).toMatchObject({ code: "UNAUTHORIZED" });
      await f.update({ actor: "human" });
      expect(
        f.cli(
          "triage",
          "approve",
          "--issue",
          "9",
          "--state",
          "ready-for-agent",
        ),
      ).toMatchObject({
        code: "BLOCKED",
        message:
          "Lifecycle transition is not allowed: review -> ready-for-agent",
      });
      expect(
        f.cli("triage", "approve", "--issue", "9", "--state", "parked"),
      ).toMatchObject({ ok: true, data: { from: "review", to: "parked" } });
      expect(
        f.cli(
          "triage",
          "approve",
          "--issue",
          "9",
          "--state",
          "ready-for-agent",
        ),
      ).toMatchObject({
        ok: true,
        data: {
          from: "parked",
          to: "ready-for-agent",
          labels: ["status:ready-for-agent"],
        },
      });
    }, 30_000);

    it("refuses dirty, unclaimed, default-branch and existing-operation synchronization without cleanup", async () => {
      const f = await fixture(
        {},
        path.resolve("test/fixtures/dispatch-main.mjs"),
      );
      await writeFile(path.join(f.repo, "src/main.txt"), "uncommitted work\n");
      expect(
        f.cli("build", "sync", "--issue", "9", "--lane-nonce", nonce),
      ).toMatchObject({ code: "DIRTY" });
      expect(await readFile(path.join(f.repo, "src/main.txt"), "utf8")).toBe(
        "uncommitted work\n",
      );
      expect(
        f.cli(
          "build",
          "commit",
          "--issue",
          "9",
          "--lane-nonce",
          nonce,
          "--paths",
          "src/main.txt",
          "--message",
          "Preserve edits",
        ),
      ).toMatchObject({ ok: true });
      const before = f.git("rev-parse", "HEAD");
      expect(
        f.cli(
          "build",
          "sync",
          "--issue",
          "9",
          "--lane-nonce",
          "33333333-3333-4333-8333-333333333333",
        ),
      ).toMatchObject({ code: "UNAUTHORIZED" });
      f.git("switch", "--quiet", "main");
      expect(
        f.cli("build", "sync", "--issue", "9", "--lane-nonce", nonce),
      ).toMatchObject({ code: "BLOCKED" });
      expect(f.git("rev-parse", "HEAD")).toBe(f.baseSha);
      f.git("switch", "--quiet", "feature");
      const foreign = f.git(
        "commit-tree",
        f.git("rev-parse", "HEAD^{tree}"),
        "-p",
        before,
        "-m",
        "An independent pending merge",
      );
      f.git("merge", "--no-ff", "--no-commit", "--no-edit", foreign);
      expect(f.git("status", "--porcelain")).toBe("");
      expect(
        f.cli("build", "sync", "--issue", "9", "--lane-nonce", nonce),
      ).toMatchObject({
        code: "BLOCKED",
        data: { operation: "MERGE_HEAD" },
      });
      expect(f.git("rev-parse", "MERGE_HEAD")).toBe(foreign);
      expect(f.git("rev-parse", "HEAD")).toBe(before);
    }, 60_000);

    it("rejects a spoofed managed dirty resume environment", async () => {
      const f = await fixture(
        {},
        path.resolve("test/fixtures/dispatch-main.mjs"),
      );
      await writeFile(
        path.join(f.repo, "src/main.txt"),
        "resumed builder implementation\n",
      );
      const managedEnvironment = {
        AGENT_PIPELINE_MANAGED_DIRTY_RESUME: "1",
        AGENT_PIPELINE_ROLE: "builder",
        AGENT_PIPELINE_WORKER_RUN_ID: "44444444-4444-4444-8444-444444444444",
        AGENT_PIPELINE_ISSUE: "9",
        AGENT_PIPELINE_LANE_NONCE: nonce,
        AGENT_PIPELINE_WORKTREE: f.repo,
      };
      expect(
        f.runCli(
          f.repo,
          ["build", "sync", "--issue", "9", "--lane-nonce", nonce],
          managedEnvironment,
        ),
      ).toMatchObject({ ok: false, code: "DIRTY" });
      expect(
        f.runCli(
          f.repo,
          ["build", "prepare", "--issue", "9", "--lane-nonce", nonce],
          managedEnvironment,
        ),
      ).toMatchObject({ ok: false, code: "DIRTY" });
    }, 60_000);

    it("rejects a no-op builder stage and retains its explanation only in local output", async () => {
      const f = await fixture(
        {},
        path.resolve("test/fixtures/dispatch-main.mjs"),
        false,
      );
      const explanation = `Cannot write files in ${f.repo}`;
      const worker = path.join(f.root, "bin", "copilot");
      await writeFile(
        worker,
        `#!/usr/bin/env node
process.stdout.write(JSON.stringify({result:${JSON.stringify(explanation)}})+'\\n');
`,
      );
      await chmod(worker, 0o755);
      const stopped = f.runCli(
        f.repo,
        [
          "agent",
          "run",
          "--role",
          "builder",
          "--issue",
          "9",
          "--runtime",
          "copilot",
        ],
        {},
        90_000,
      );
      expect(stopped, JSON.stringify(stopped)).toMatchObject({
        ok: false,
        code: "COMMAND_FAILED",
        data: {
          execution: "completed",
          delivery: "not-asserted",
          workerCount: 1,
          observation: {
            observed: { next: "builder" },
          },
        },
      });
      expect(stopped.message).toContain("Builder produced no change");
      const observation = stopped.data.observation as {
        commit?: { before: string; after: string };
        workers: Array<{ outputFile: string }>;
      };
      expect(observation.commit).toBeUndefined();
      expect(observation.workers).toHaveLength(1);
      const outputFile = observation.workers[0]!.outputFile;
      expect(outputFile).toMatch(/runtime-output\.json$/);
      const metadata = JSON.parse(
        await readFile(
          path.join(f.repo, ".git/agent-pipeline/lanes/9.json"),
          "utf8",
        ),
      ) as { worktree: string };
      expect(f.git("-C", metadata.worktree, "rev-parse", "HEAD")).toBe(
        f.baseSha,
      );
      expect(f.git("-C", metadata.worktree, "status", "--porcelain")).toBe("");
      expect(outputFile).toContain(".git/agent-pipeline/");
      expect(JSON.parse(await readFile(outputFile, "utf8"))).toEqual({
        stdout: `${JSON.stringify({ result: explanation })}\n`,
        stderr: "",
        stdoutFile: path.join(path.dirname(outputFile), "runtime-stdout.jsonl"),
        stderrFile: path.join(path.dirname(outputFile), "runtime-stderr.log"),
      });
      expect(
        await readFile(
          path.join(path.dirname(outputFile), "runtime-stdout.jsonl"),
          "utf8",
        ),
      ).toBe(`${JSON.stringify({ result: explanation })}\n`);
      const state = JSON.parse(await readFile(f.statePath, "utf8")) as {
        prs: Record<string, unknown>;
        comments: Record<string, Array<{ body: string }>>;
      };
      expect(state.prs).toEqual({});
      expect(JSON.stringify(state.comments)).not.toContain(explanation);
      expect(JSON.stringify(state.comments)).not.toContain(outputFile);
    }, 120_000);

    it.each([false, true])(
      "resumes dirty work after main moves through scheduler preflight (conflict: %s)",
      async (conflict) => {
        const f = await fixture(
          {},
          path.resolve("test/fixtures/dispatch-main.mjs"),
          false,
        );
        const workerLog = path.join(f.home, "managed-worker.jsonl");
        const worker = path.join(f.root, "bin", "copilot");
        await writeFile(
          worker,
          `#!/usr/bin/env node
import {appendFileSync,readFileSync,writeFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import path from 'node:path';
const authority = Object.keys(process.env).filter((name) =>
  name === 'AGENT_PIPELINE_MANAGED_DIRTY_RESUME' ||
  name.startsWith('AGENT_PIPELINE_DIRTY_RESUME_'));
const target = path.join(process.cwd(), 'src/main.txt');
const first = readFileSync(target, 'utf8') === 'base\\n';
appendFileSync(${JSON.stringify(workerLog)}, JSON.stringify({first, authority})+'\\n');
if (first) {
  writeFileSync(target, 'managed continuation\\n');
  process.stdout.write('{"result":"edit-only"}\\n');
  process.exit(0);
}
const invoke = (...args) => {
  const result = spawnSync('agent-pipeline', args, {
    cwd: process.cwd(), env: process.env, encoding: 'utf8'
  });
  let outcome;
  try {
    outcome = JSON.parse(result.stdout);
  } catch {
    throw new Error('Invalid CLI output: '+result.stdout+'\\n'+result.stderr);
  }
  if (result.status !== 0 || !outcome.ok) {
    throw new Error('CLI failed: '+JSON.stringify(outcome));
  }
  return outcome;
};
const issue = process.env.AGENT_PIPELINE_ISSUE;
const lane = process.env.AGENT_PIPELINE_LANE_NONCE;
if (${conflict}) {
  const prompt = process.argv.join('\\n');
  if (!prompt.includes('Guarded synchronization conflict inventory') ||
      !prompt.includes('src/main.txt')) throw new Error('Missing conflict repair brief');
  writeFileSync(target, 'managed continuation\\nsibling implementation\\n');
  invoke('build','sync','--issue',issue,'--lane-nonce',lane,'--continue');
}
invoke('build','commit','--issue',issue,'--lane-nonce',lane,
  '--paths','src/main.txt','--message','Resume managed builder work');
invoke('build','prepare','--issue',issue,'--lane-nonce',lane);
const evidence = invoke('verify','commands','--issue',issue,'--lane-nonce',lane);
invoke('build','push','--issue',issue,'--lane-nonce',lane);
invoke('build','open-pr','--issue',issue,'--lane-nonce',lane,
  '--evidence',evidence.data.output,'--title','feat: resume managed builder work',
  '--body','Publishes retained scoped work.','--deviations','None.');
process.stdout.write('{"result":"published"}\\n');
`,
        );
        await chmod(worker, 0o755);

        const runStage = () =>
          f.runCli(
            f.repo,
            [
              "agent",
              "run",
              "--role",
              "builder",
              "--issue",
              "9",
              "--runtime",
              "copilot",
            ],
            {},
            90_000,
          );
        const firstStage = runStage();
        expect(firstStage, JSON.stringify(firstStage)).toMatchObject({
          ok: false,
          code: "COMMAND_FAILED",
          data: { workerCount: 1, delivery: "not-asserted" },
        });
        expect(firstStage.message).toContain("Builder produced no change");

        const metadata = JSON.parse(
          await readFile(
            path.join(f.repo, ".git/agent-pipeline/lanes/9.json"),
            "utf8",
          ),
        ) as { branch: string; nonce: string; worktree: string };
        expect(
          await readFile(path.join(metadata.worktree, "src/main.txt"), "utf8"),
        ).toBe("managed continuation\n");
        expect(
          f.cliAt(
            metadata.worktree,
            "claim",
            "acquire",
            "--issue",
            "9",
            "--lane-nonce",
            metadata.nonce,
          ),
        ).toMatchObject({ ok: true });
        expect(
          f.cliAt(
            metadata.worktree,
            "build",
            "sync",
            "--issue",
            "9",
            "--lane-nonce",
            metadata.nonce,
          ),
        ).toMatchObject({ ok: false, code: "DIRTY" });

        const base = await advanceSiblingLane(f, conflict);
        const resumedStage = runStage();
        expect(
          resumedStage,
          JSON.stringify({
            resumedStage,
            workerLog: await readFile(workerLog, "utf8"),
          }),
        ).toMatchObject({
          ok: true,
          code: "OK",
          data: { workerCount: 1, delivery: "pull-request" },
        });
        const state = JSON.parse(await readFile(f.statePath, "utf8")) as {
          actor: string;
          prs: Record<
            string,
            { body: string; headSha: string; state: string; title: string }
          >;
          comments: Record<
            string,
            Array<{ body: string; user: { login: string } }>
          >;
        };
        const pr = state.prs["7"]!;
        const verificationComment = state.comments["7"]!.find((comment) =>
          comment.body.includes("agent-pipeline:verification:"),
        )!;
        const build = decodeArtifact(pr.body, "build-record");
        const evidence = decodeArtifact(
          verificationComment.body,
          "verification",
        );
        const head = f.git("-C", metadata.worktree, "rev-parse", "HEAD");
        expect(f.git("-C", metadata.worktree, "merge-base", base, head)).toBe(
          base,
        );
        expect(
          await readFile(path.join(metadata.worktree, "src/main.txt"), "utf8"),
        ).toBe(
          conflict
            ? "managed continuation\nsibling implementation\n"
            : "managed continuation\n",
        );
        expect(pr).toMatchObject({
          headSha: head,
          state: "open",
          title: "feat: resume managed builder work",
        });
        expect(state.actor).toBe("builder");
        expect(verificationComment.user.login).toBe("builder");
        expect(build).toMatchObject({
          issue: 9,
          sha: head,
          builder: "builder",
          claimant: "builder",
          laneNonce: metadata.nonce,
          evidenceDigest: evidence?.digest,
        });
        expect(evidence).toMatchObject({
          issue: 9,
          sha: head,
          actor: "builder",
        });
        expect(
          f
            .git("ls-remote", f.remote, `refs/heads/${metadata.branch}`)
            .split(/\s+/)[0],
        ).toBe(head);
        expect(f.git("-C", metadata.worktree, "status", "--porcelain")).toBe(
          "",
        );
        const workerRuns = (await readFile(workerLog, "utf8"))
          .trim()
          .split("\n")
          .map(
            (line) =>
              JSON.parse(line) as { first: boolean; authority: string[] },
          );
        expect(workerRuns).toEqual([
          { first: true, authority: [] },
          { first: false, authority: [] },
        ]);
      },
      120_000,
    );

    it("rejects a no-op repair and resumes a committed-unpushed repair without another commit", async () => {
      const f = await fixture(
        {},
        path.resolve("test/fixtures/dispatch-main.mjs"),
        false,
      );
      const modeFile = path.join(f.home, "repair-mode");
      await writeFile(modeFile, "noop");
      const explanation =
        "No repair was made; the pull request head is unchanged";
      const worker = path.join(f.root, "bin", "copilot");
      await writeFile(
        worker,
        `#!/usr/bin/env node
import {readFileSync,writeFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
const issue = process.env.AGENT_PIPELINE_ISSUE;
const lane = process.env.AGENT_PIPELINE_LANE_NONCE;
const pr = process.env.AGENT_PIPELINE_PR;
if (pr && readFileSync(${JSON.stringify(modeFile)}, 'utf8') === 'noop') {
  process.stdout.write(JSON.stringify({result:${JSON.stringify(explanation)}})+'\\n');
  process.exit(0);
}
const invoke = (...args) => {
  const result = spawnSync('agent-pipeline', args, {
    cwd:process.cwd(), env:process.env, encoding:'utf8'
  });
  const outcome = JSON.parse(result.stdout);
  if (result.status !== 0 || !outcome.ok) throw new Error(JSON.stringify(outcome));
  return outcome;
};
const scope = ['--issue',issue,'--lane-nonce',lane,...(pr ? ['--pr',pr] : [])];
const synchronized = invoke('build','sync',...scope);
const prepared = invoke('build','prepare',...scope);
const resume = pr && readFileSync(${JSON.stringify(modeFile)}, 'utf8') === 'push-existing';
if (resume && (synchronized.data.repair.state !== 'committed-unpushed' ||
    prepared.data.repair.state !== 'committed-unpushed' ||
    synchronized.data.repair.publishedHeadSha === synchronized.data.sha ||
    prepared.data.repair.commits.length !== 1)) throw new Error('Expected a validated local descendant');
let committed;
if (resume) {
  committed = {data:{sha:prepared.data.sha}};
} else {
  writeFileSync('src/main.txt', pr ? 'repaired implementation\\n' : 'implementation\\n');
  committed = invoke('build','commit',...scope,
    '--paths','src/main.txt','--message',pr ? 'Repair implementation' : 'Implement issue');
  if (pr && readFileSync(${JSON.stringify(modeFile)}, 'utf8') === 'commit-only') {
    process.stdout.write('{"result":"committed but not pushed"}\\n');
    process.exit(0);
  }
  invoke('build','prepare',...scope);
}
const evidence = invoke('verify','commands',...scope);
invoke('build','push',...scope);
if (pr) {
  const stateFile = ${JSON.stringify(f.statePath)};
  const state = JSON.parse(readFileSync(stateFile,'utf8'));
  state.prs[pr].headSha = committed.data.sha;
  writeFileSync(stateFile,JSON.stringify(state));
  invoke('verify','write','--pr',pr,'--evidence',evidence.data.output,'--lane-nonce',lane);
} else {
  invoke('build','open-pr',...scope,'--evidence',evidence.data.output,
    '--title','fix: implement issue','--body','Implements the issue.','--deviations','None.');
}
process.stdout.write('{"result":"published"}\\n');
`,
      );
      await chmod(worker, 0o755);
      const runStage = (target: "--issue" | "--pr", number: string) =>
        f.runCli(
          f.repo,
          [
            "agent",
            "run",
            "--role",
            "builder",
            target,
            number,
            "--runtime",
            "copilot",
          ],
          {},
          90_000,
        );
      const initial = runStage("--issue", "9");
      expect(initial, JSON.stringify(initial)).toMatchObject({
        ok: true,
        code: "OK",
        data: { delivery: "pull-request" },
      });
      const readState = async () =>
        JSON.parse(await readFile(f.statePath, "utf8")) as {
          prs: Record<string, { headSha: string; headRef: string }>;
          comments: Record<string, Array<{ body: string }>>;
        };
      const before = (await readState()).prs["7"]!.headSha;
      await f.update({ actor: "reviewer" });
      expect(
        f.cli(
          "review",
          "post",
          "--pr",
          "7",
          "--sha",
          before,
          "--namespace",
          "source",
          "--verdict",
          "request-changes",
          "--summary",
          "Repair the implementation",
        ),
      ).toMatchObject({ ok: true });
      await f.update({ actor: "builder" });
      const stopped = runStage("--pr", "7");
      expect(stopped, JSON.stringify(stopped)).toMatchObject({
        ok: false,
        code: "COMMAND_FAILED",
        data: {
          execution: "completed",
          delivery: "not-asserted",
          workerCount: 1,
          observation: {
            observed: { pr: 7, headSha: before, next: "builder" },
          },
        },
      });
      expect(stopped.message).toContain("Builder produced no change");
      const observation = stopped.data.observation as {
        commit?: unknown;
        pullRequest?: unknown;
        workers: Array<{ outputFile: string }>;
      };
      expect(observation.commit).toBeUndefined();
      expect(observation.pullRequest).toBeUndefined();
      expect(
        await readFile(observation.workers[0]!.outputFile, "utf8"),
      ).toContain(explanation);
      const unchanged = await readState();
      expect(unchanged.prs["7"]!.headSha).toBe(before);
      expect(JSON.stringify(unchanged.comments)).not.toContain(explanation);

      await writeFile(modeFile, "commit-only");
      const localOnly = runStage("--pr", "7");
      expect(localOnly, JSON.stringify(localOnly)).toMatchObject({
        ok: false,
        code: "BUILD_PUSH_REQUIRED",
        data: {
          execution: "completed",
          delivery: "committed-unpushed",
          observation: { commit: { before }, observed: { headSha: before } },
        },
      });
      const localHead = (
        localOnly.data.observation as { commit: { after: string } }
      ).commit.after;
      expect(localHead).not.toBe(before);
      expect((await readState()).prs["7"]!.headSha).toBe(before);
      const branch = unchanged.prs["7"]!.headRef;
      expect(
        f.git("ls-remote", f.remote, `refs/heads/${branch}`).split(/\s+/)[0],
      ).toBe(before);
      await writeFile(modeFile, "push-existing");
      const repaired = runStage("--pr", "7");
      const published = await readState();
      const after = published.prs["7"]!.headSha;
      expect(after).toBe(localHead);
      expect(
        f
          .git(
            "ls-remote",
            f.remote,
            `refs/heads/${published.prs["7"]!.headRef}`,
          )
          .split(/\s+/)[0],
      ).toBe(after);
      expect(repaired, JSON.stringify(repaired)).toMatchObject({
        ok: true,
        code: "OK",
        data: {
          execution: "completed",
          delivery: "pull-request",
          workerCount: 1,
          observation: {
            pullRequest: { number: 7, before, after },
            observed: { pr: 7, headSha: after, next: "reviewer" },
          },
        },
      });
      expect(
        (repaired.data.observation as { commit?: unknown }).commit,
      ).toBeUndefined();
    }, 180_000);
  });
}

export function siblingLaneTests() {
  describe("real CLI local delivery: sibling lanes", () => {
    it("routes green CI without a verdict behind main through a managed builder sync stage", async () => {
      const f = await fixture(
        {},
        path.resolve("test/fixtures/dispatch-main.mjs"),
        false,
      );
      await writeFile(
        path.join(f.home, "pipeline-config/config.yml"),
        JSON.stringify({
          schemaVersion: 1,
          orchestrator: "human",
          credentials: {
            builder: { actor: "builder", tokenEnv: "BUILDER_FIXTURE_TOKEN" },
            reviewer: { actor: "reviewer", tokenEnv: "REVIEWER_FIXTURE_TOKEN" },
            shipper: { actor: "shipper", tokenEnv: "SHIPPER_FIXTURE_TOKEN" },
          },
        }),
      );
      const worker = path.join(f.root, "bin", "copilot");
      const workerLog = path.join(f.home, "sync-worker.jsonl");
      await writeFile(
        worker,
        `#!/usr/bin/env node
import {appendFileSync,readFileSync,writeFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
const issue = process.env.AGENT_PIPELINE_ISSUE;
const lane = process.env.AGENT_PIPELINE_LANE_NONCE;
const pr = process.env.AGENT_PIPELINE_PR;
appendFileSync(${JSON.stringify(workerLog)}, JSON.stringify({pr:pr ?? null})+'\\n');
const invoke = (...args) => {
  const result = spawnSync('agent-pipeline', args, {
    cwd:process.cwd(), env:process.env, encoding:'utf8'
  });
  const outcome = JSON.parse(result.stdout);
  if (result.status !== 0 || !outcome.ok) throw new Error(JSON.stringify(outcome));
  return outcome;
};
const scope = ['--issue',issue,'--lane-nonce',lane,...(pr ? ['--pr',pr] : [])];
invoke('build','sync',...scope);
let prepared = invoke('build','prepare',...scope);
if (!pr) {
  writeFileSync('src/main.txt','remaining lane implementation\\n');
  invoke('build','commit',...scope,
    '--paths','src/main.txt','--message','Implement remaining lane');
  prepared = invoke('build','prepare',...scope);
}
const evidence = invoke('verify','commands',...scope);
invoke('build','push',...scope);
if (pr) {
  const file = ${JSON.stringify(f.statePath)};
  const state = JSON.parse(readFileSync(file,'utf8'));
  state.prs[pr].headSha = prepared.data.sha;
  state.prs[pr].baseSha = state.baseSha;
  writeFileSync(file,JSON.stringify(state));
  invoke('verify','write','--pr',pr,'--evidence',evidence.data.output,'--lane-nonce',lane);
} else {
  invoke('build','open-pr',...scope,'--evidence',evidence.data.output,
    '--title','fix: implement remaining lane','--body','Implements the issue.','--deviations','None.');
}
process.stdout.write('{"result":"published"}\\n');
`,
      );
      await chmod(worker, 0o755);
      const runBuilder = () =>
        f.runCli(
          f.repo,
          [
            "agent",
            "run",
            "--role",
            "builder",
            "--issue",
            "9",
            "--runtime",
            "copilot",
          ],
          {},
          90_000,
        );
      const initial = runBuilder();
      expect(initial, JSON.stringify(initial)).toMatchObject({
        ok: true,
        code: "OK",
        data: { workerCount: 1, delivery: "pull-request" },
      });
      const state = JSON.parse(await readFile(f.statePath, "utf8")) as {
        prs: Record<
          string,
          { headSha: string; baseSha?: string; headRef: string }
        >;
        comments: Record<string, Array<{ body: string }>>;
        checks: Array<{ status: string; conclusion: string }>;
      };
      const before = state.prs["7"]!.headSha;
      expect(state.checks).toEqual([
        expect.objectContaining({ status: "completed", conclusion: "success" }),
      ]);
      expect(
        state.comments["7"]!.some(
          (comment) =>
            decodeArtifact(comment.body, "review-verdict") !== undefined,
        ),
      ).toBe(false);
      state.prs["7"]!.baseSha = f.baseSha;
      await f.update({ prs: state.prs });
      const base = await advanceSiblingLane(f);
      expect(f.git("merge-base", base, before)).not.toBe(base);
      for (const target of ["9", "7"]) {
        const routed = f.cli("operate", "next-state", target);
        expect(routed, JSON.stringify(routed)).toMatchObject({
          ok: true,
          code: "OK",
          data: {
            target: { kind: "pull-request", number: 7, issue: 9, sha: before },
            next: "builder",
            stop: null,
            blocked: { code: "STALE", data: { baseSha: base } },
          },
        });
        expect(routed).toHaveProperty(
          "data.reason",
          expect.stringContaining("build sync"),
        );
      }
      for (const role of ["reviewer", "shipper"]) {
        await f.update({ actor: role });
        const tokenEnv = `${role.toUpperCase()}_FIXTURE_TOKEN`;
        const refused = f.runCli(
          f.repo,
          ["agent", "run", "--role", role, "--pr", "7", "--runtime", "copilot"],
          { [tokenEnv]: `local-delivery-${role}-fixture-secret` },
        );
        expect(refused, JSON.stringify(refused)).toMatchObject({
          ok: false,
          code: "STALE",
          data: { sha: before, baseSha: base },
        });
      }
      expect(
        f.runCli(f.repo, ["ship", "check", "--pr", "7"], {
          SHIPPER_FIXTURE_TOKEN: "local-delivery-shipper-fixture-secret",
        }),
      ).toMatchObject({ ok: false, code: "STALE" });
      await f.update({ actor: "builder" });
      const synchronized = runBuilder();
      expect(synchronized, JSON.stringify(synchronized)).toMatchObject({
        ok: true,
        code: "OK",
        data: {
          workerCount: 1,
          delivery: "pull-request",
          observation: {
            pullRequest: { number: 7, before },
            observed: { pr: 7, next: "reviewer" },
          },
        },
      });
      const published = JSON.parse(
        await readFile(f.statePath, "utf8"),
      ) as typeof state;
      const after = published.prs["7"]!.headSha;
      expect(after).not.toBe(before);
      expect(f.git("merge-base", base, after)).toBe(base);
      expect(f.git("show", `${after}:src/main.txt`)).toBe(
        "remaining lane implementation",
      );
      expect(f.git("show", `${after}:src/sibling.txt`)).toBe(
        "sibling implementation",
      );
      expect(
        f
          .git(
            "ls-remote",
            f.remote,
            `refs/heads/${published.prs["7"]!.headRef}`,
          )
          .split(/\s+/)[0],
      ).toBe(after);
      const verification = published.comments["7"]!.map((comment) =>
        decodeArtifact(comment.body, "verification"),
      )
        .filter((artifact) => artifact !== undefined)
        .at(-1);
      expect(verification).toMatchObject({ sha: after, policySha: base });
      expect(
        (await readFile(workerLog, "utf8"))
          .trim()
          .split("\n")
          .map((line): unknown => JSON.parse(line)),
      ).toEqual([{ pr: null }, { pr: "7" }]);
    }, 180_000);

    it("honors a rejecting merge hook and restores only its own uncommitted merge", async () => {
      const f = await fixture(
        {},
        path.resolve("test/fixtures/dispatch-main.mjs"),
      );
      const before = f.git("rev-parse", "HEAD");
      await advanceSiblingLane(f);
      await mergeHooks(f, true);
      expect(
        f.cli("build", "sync", "--issue", "9", "--lane-nonce", nonce),
      ).toMatchObject({
        code: "BLOCKED",
        data: { beforeSha: before, restored: true, conflicts: [] },
      });
      expect(f.git("rev-parse", "HEAD")).toBe(before);
      expect(f.git("status", "--porcelain")).toBe("");
      const hooks = (
        await readFile(path.join(f.home, "merge-hooks.jsonl"), "utf8")
      )
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(hooks).toEqual([
        { name: "pre-merge-commit", role: "builder", tokenNames: [] },
      ]);
    }, 60_000);

    it("synchronizes the remaining lane after a sibling advances the trusted base", async () => {
      const f = await fixture(
        {},
        path.resolve("test/fixtures/dispatch-main.mjs"),
      );
      await writeFile(
        path.join(f.repo, "src/main.txt"),
        "remaining lane implementation\n",
      );
      expect(
        f.cli(
          "build",
          "commit",
          "--issue",
          "9",
          "--lane-nonce",
          nonce,
          "--paths",
          "src/main.txt",
          "--message",
          "Implement remaining lane",
        ),
      ).toMatchObject({ ok: true });
      const before = f.git("rev-parse", "HEAD");
      expect(
        f.cli("build", "push", "--issue", "9", "--lane-nonce", nonce),
      ).toMatchObject({ ok: true });
      const evidence = f.cli(
        "verify",
        "commands",
        "--issue",
        "9",
        "--lane-nonce",
        nonce,
      );
      expect(evidence).toMatchObject({ ok: true });
      expect(
        f.cli(
          "build",
          "open-pr",
          "--issue",
          "9",
          "--lane-nonce",
          nonce,
          "--evidence",
          String(evidence.data.output),
          "--title",
          "feat: finish the remaining lane",
          "--body",
          "Implementation",
          "--deviations",
          "None.",
        ),
      ).toMatchObject({ ok: true });
      const base = await advanceSiblingLane(f);
      expect(f.cli("claim", "status", "--issue", "9")).toMatchObject({
        ok: true,
        data: { winner: { actor: "builder", laneNonce: nonce } },
      });
      expect(
        f.cli(
          "build",
          "prepare",
          "--issue",
          "9",
          "--lane-nonce",
          nonce,
          "--pr",
          "7",
        ),
      ).toMatchObject({ code: "MOVED" });
      expect(
        f.cli(
          "verify",
          "commands",
          "--issue",
          "9",
          "--lane-nonce",
          nonce,
          "--pr",
          "7",
        ),
      ).toMatchObject({ code: "MOVED" });
      await mergeHooks(f);
      const synced = f.cli(
        "build",
        "sync",
        "--issue",
        "9",
        "--lane-nonce",
        nonce,
        "--pr",
        "7",
      );
      expect(synced, JSON.stringify(synced)).toMatchObject({
        ok: true,
        data: {
          beforeSha: before,
          policySha: base,
          idempotent: false,
        },
      });
      const after = f.git("rev-parse", "HEAD");
      expect(after).not.toBe(before);
      expect(
        f.git("rev-list", "--parents", "-n", "1", "HEAD").split(" "),
      ).toEqual([after, before, base]);
      expect(f.git("status", "--porcelain")).toBe("");
      expect(f.git("show", "HEAD:src/main.txt")).toBe(
        "remaining lane implementation",
      );
      expect(f.git("show", "HEAD:src/sibling.txt")).toBe(
        "sibling implementation",
      );
      expect(f.git("rev-parse", "refs/heads/main")).toBe(f.baseSha);
      expect(
        f.git("ls-remote", f.remote, "refs/heads/main").split(/\s+/)[0],
      ).toBe(base);
      expect(
        f.cli(
          "build",
          "sync",
          "--issue",
          "9",
          "--lane-nonce",
          nonce,
          "--pr",
          "7",
        ),
      ).toMatchObject({ ok: true, data: { sha: after, idempotent: true } });
      const hooks = (
        await readFile(path.join(f.home, "merge-hooks.jsonl"), "utf8")
      )
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(hooks).toEqual([
        { name: "pre-merge-commit", role: "builder", tokenNames: [] },
        { name: "post-merge", role: "builder", tokenNames: [] },
      ]);
      const calls = (
        await readFile(path.join(f.home, "git-calls.jsonl"), "utf8")
      )
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { args: string[]; scoped: boolean });
      const fetches = calls.filter((call) => call.args[0] === "fetch");
      expect(fetches.length).toBeGreaterThanOrEqual(1);
      expect(
        fetches.every(
          (call) =>
            call.scoped &&
            call.args.includes(base) &&
            call.args.includes("https://github.com/owner/repo.git"),
        ),
      ).toBe(true);
      expect(
        f.cli(
          "verify",
          "write",
          "--pr",
          "7",
          "--lane-nonce",
          nonce,
          "--evidence",
          String(evidence.data.output),
        ),
      ).toMatchObject({ code: "STALE" });
      expect(
        f.cli(
          "build",
          "prepare",
          "--issue",
          "9",
          "--lane-nonce",
          nonce,
          "--pr",
          "7",
        ),
      ).toMatchObject({ ok: true });
      expect(
        f.cli(
          "verify",
          "commands",
          "--issue",
          "9",
          "--lane-nonce",
          nonce,
          "--pr",
          "7",
        ),
      ).toMatchObject({
        ok: true,
        data: { evidence: { sha: after, policySha: base } },
      });
    }, 90_000);
  });
}

async function operatorFixture(overrides: Partial<PipelineConfig> = {}) {
  const f = await fixture(
    overrides,
    path.resolve("test/fixtures/dispatch-main.mjs"),
    false,
  );
  const tokens = {
    HUMAN_FIXTURE_TOKEN: "local-operator-fixture-credential",
    REVIEWER_FIXTURE_TOKEN: "local-reviewer-fixture-credential",
    SHIPPER_FIXTURE_TOKEN: "local-shipper-fixture-credential",
  };
  await writeFile(
    path.join(f.home, "pipeline-config/config.yml"),
    JSON.stringify({
      schemaVersion: 1,
      orchestrator: "human",
      credentials: {
        operator: { actor: "human", tokenEnv: "HUMAN_FIXTURE_TOKEN" },
        reviewer: { actor: "reviewer", tokenEnv: "REVIEWER_FIXTURE_TOKEN" },
        shipper: { actor: "shipper", tokenEnv: "SHIPPER_FIXTURE_TOKEN" },
        builder: { actor: "builder", tokenEnv: "BUILDER_FIXTURE_TOKEN" },
      },
    }),
  );
  await writeFile(
    path.join(f.repo, "src/main.txt"),
    "operator-authored change\n",
  );
  f.git("add", "src/main.txt");
  f.git("commit", "--quiet", "-m", "docs: record operator change");
  f.git("push", "--quiet", f.remote, "feature");
  const headSha = f.git("rev-parse", "HEAD");
  await f.update({
    actor: "human",
    actorsByToken: {
      [tokens.HUMAN_FIXTURE_TOKEN]: "human",
      [tokens.REVIEWER_FIXTURE_TOKEN]: "reviewer",
      [tokens.SHIPPER_FIXTURE_TOKEN]: "shipper",
      "local-delivery-builder-fixture-secret": "builder",
    },
    prs: {
      "7": {
        number: 7,
        title: "docs: record operator change",
        body: "## Summary\n\nOperator change.\n\n## Issue contract\n\nCloses #9\n\n## Verification\n\nRequired CI.\n\n## Deviations\n\nNone.\n\n## Evidence\n\nRequired CI at this head.",
        author: "human",
        state: "open",
        headSha,
      },
    },
  });
  const cli = (...args: string[]) => f.runCli(f.repo, args, tokens, 90_000);
  const bind = (...args: string[]) =>
    cli("operate", "bind", "--issue", "9", "--pr", "7", ...args);
  const readState = async () =>
    JSON.parse(await readFile(f.statePath, "utf8")) as {
      actorsByToken: Record<string, string>;
      prs: Record<
        string,
        {
          body: string;
          author: string;
          headSha: string;
          state: string;
          draft?: boolean;
        }
      >;
      comments: Record<
        string,
        Array<{ id: number; body: string; user: { login: string } }>
      >;
      issues: Record<string, { labels: string[] }>;
      calls: unknown[];
    };
  const updatePr = async (
    values: Partial<Awaited<ReturnType<typeof readState>>["prs"][string]>,
  ) => {
    const state = await readState();
    await f.update({
      prs: { ...state.prs, "7": { ...state.prs["7"], ...values } },
    });
  };
  const verdict = (decision = "approve", sha = headSha) =>
    cli(
      "review",
      "post",
      "--pr",
      "7",
      "--sha",
      sha,
      "--namespace",
      "source",
      "--verdict",
      decision,
      "--summary",
      "Fixture independent review.",
    );
  return { ...f, cli, bind, readState, updatePr, verdict, headSha, tokens };
}

export function operatorLaneTests() {
  describe("real CLI local delivery: operator lanes", () => {
    it("binds idempotently, routes to review, and ships with the ordinary gates", async () => {
      const f = await operatorFixture();
      expect(f.bind("--dry-run")).toMatchObject({
        ok: true,
        code: "OK",
        data: { planned: true },
      });
      expect((await f.readState()).comments).toEqual({});
      expect(f.bind()).toMatchObject({
        ok: true,
        code: "OK",
        data: {
          operatorLane: { issue: 9, pr: 7, sha: f.headSha, actor: "human" },
        },
      });
      expect(f.bind()).toMatchObject({ ok: true, data: { idempotent: true } });
      const state = await f.readState();
      expect(state.comments["9"]).toHaveLength(1);
      expect(state.comments["7"]).toHaveLength(1);
      expect(state.issues["9"]!.labels).toEqual(["status:review"]);
      expect(f.cli("operate", "next-state", "9")).toMatchObject({
        ok: true,
        data: {
          next: "reviewer",
          stop: null,
          lane: "operator",
          target: { issue: 9, number: 7 },
        },
      });
      expect(f.cli("review", "scope", "--pr", "7")).toMatchObject({
        ok: true,
        data: {
          operatorLane: { issue: 9 },
          verification: { source: "required-ci", sha: f.headSha },
          disallowedReviewers: ["human"],
        },
      });
      expect(f.cli("ship", "check", "--pr", "7")).toMatchObject({
        ok: false,
        code: "BLOCKED",
        message: "Trusted independent verdicts are missing",
      });
      expect(f.verdict()).toMatchObject({ ok: true });
      expect(f.cli("ship", "check", "--pr", "7")).toMatchObject({ ok: true });
      expect(
        f.cli("ship", "enqueue", "--pr", "7", "--sha", f.headSha, "--dry-run"),
      ).toMatchObject({ ok: true });
      await f.update({
        checks: [
          { id: 1, name: "test", status: "completed", conclusion: "failure" },
        ],
      });
      expect(f.cli("ship", "check", "--pr", "7")).toMatchObject({
        ok: false,
        code: "BLOCKED",
        data: { failedChecks: ["test"] },
      });
      expect(f.cli("operate", "next-state", "9")).toMatchObject({
        ok: true,
        data: { next: null, stop: "operator must repair failing CI" },
      });
      await f.update({
        checks: [
          { id: 1, name: "test", status: "completed", conclusion: "success" },
        ],
        mergeOnEnqueue: true,
      });
      expect(
        f.cli("ship", "enqueue", "--pr", "7", "--sha", f.headSha),
      ).toMatchObject({
        ok: true,
        data: { merged: true, sha: f.headSha },
      });
      expect((await f.readState()).issues["9"]!.labels).toEqual([
        "status:merged",
      ]);
      expect(
        f.cli("ship", "enqueue", "--pr", "7", "--sha", f.headSha),
      ).toMatchObject({
        ok: true,
        data: { idempotent: true, merged: true },
      });
    }, 90_000);

    it("starts an isolated reviewer with required reading and no builder claim", async () => {
      const f = await operatorFixture({ readFirst: [".agent-pipeline.yml"] });
      expect(f.bind()).toMatchObject({ ok: true });
      const worker = path.join(f.root, "bin", "copilot");
      await writeFile(
        worker,
        `#!/usr/bin/env node
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {digest,stableJson} from ${JSON.stringify(path.resolve("dist/artifacts.js"))};
if (process.env.AGENT_PIPELINE_ROLE !== 'reviewer') throw new Error('Not a reviewer');
const manifest = JSON.parse(readFileSync(path.join(process.env.AGENT_PIPELINE_STAGE_DIRECTORY,'reading/manifest.json'),'utf8'));
const result = spawnSync('agent-pipeline', ['review','post','--pr','7',
  '--sha',${JSON.stringify(f.headSha)},'--namespace','source','--verdict','approve',
  '--summary','Fixture independent review.','--reading-digest',digest(stableJson(manifest.readingList))],
  {cwd:process.cwd(),env:process.env,encoding:'utf8'});
if (result.status !== 0) throw new Error(result.stdout + result.stderr);
process.stdout.write('{"result":"reviewed"}\\n');
`,
      );
      await chmod(worker, 0o755);
      const outcome = f.cli(
        "agent",
        "run",
        "--role",
        "reviewer",
        "--pr",
        "7",
        "--runtime",
        "copilot",
      );
      const stages = path.join(f.repo, ".git/agent-pipeline/stages");
      readOnlyDirectories.push(
        ...(await readdir(stages)).map((stage) =>
          path.join(stages, stage, "reading"),
        ),
      );
      expect(outcome, JSON.stringify(outcome)).toMatchObject({
        ok: true,
        code: "OK",
        data: { issue: 9, pr: 7, workerCount: 1, execution: "completed" },
      });
      const state = await f.readState();
      expect(
        state.comments["9"]!.some((comment) =>
          comment.body.includes("agent-pipeline:claim:"),
        ),
      ).toBe(false);
      expect(
        state.comments["7"]!.some((comment) => {
          const verdict = decodeArtifact(comment.body, "review-verdict");
          return (
            verdict?.verdict === "approve" &&
            verdict.readingList?.sources[0]?.commitSha === f.baseSha
          );
        }),
      ).toBe(true);
      expect(f.cli("ship", "check", "--pr", "7")).toMatchObject({ ok: true });
    }, 90_000);

    it("keeps request-changes, stale heads and drafts with the operator, never a builder", async () => {
      const f = await operatorFixture();
      expect(f.bind()).toMatchObject({ ok: true });
      expect(f.verdict("request-changes")).toMatchObject({ ok: true });
      expect(f.cli("operate", "next-state", "9")).toMatchObject({
        ok: true,
        data: { next: null, stop: "operator changes are required" },
      });
      expect(
        f.cli("claim", "acquire", "--issue", "9", "--lane-nonce", nonce),
      ).toMatchObject({
        ok: false,
        code: "BLOCKED",
        message: "Operator lanes cannot be claimed by builders",
      });
      expect(
        f.cli("build", "prepare", "--issue", "9", "--lane-nonce", nonce),
      ).toMatchObject({
        ok: false,
        code: "BLOCKED",
        message: "Operator lanes cannot be built by role agents",
      });
      await f.updatePr({ draft: true });
      expect(f.cli("operate", "next-state", "9")).toMatchObject({
        ok: true,
        data: {
          next: null,
          stop: "operator must mark the pull request ready for review",
        },
      });
      await writeFile(path.join(f.repo, "src/main.txt"), "operator repair\n");
      f.git("add", "src/main.txt");
      f.git("commit", "--quiet", "-m", "docs: repair operator change");
      f.git("push", "--quiet", f.remote, "feature");
      const nextSha = f.git("rev-parse", "HEAD");
      await f.updatePr({ draft: false, headSha: nextSha });
      expect(f.cli("operate", "next-state", "9")).toMatchObject({
        ok: true,
        data: {
          next: null,
          stop: "operator must update the pull request and bind again",
        },
      });
      expect(f.cli("ship", "check", "--pr", "7")).toMatchObject({
        ok: false,
        code: "STALE",
      });
      expect(f.bind()).toMatchObject({
        ok: true,
        data: { operatorLane: { sha: nextSha } },
      });
      expect(f.cli("operate", "next-state", "9")).toMatchObject({
        ok: true,
        data: { next: "reviewer" },
      });
      expect(f.cli("ship", "check", "--pr", "7")).toMatchObject({
        ok: false,
        code: "BLOCKED",
      });
      expect(f.verdict("approve", nextSha)).toMatchObject({ ok: true });
      expect(f.cli("ship", "check", "--pr", "7")).toMatchObject({ ok: true });
    }, 90_000);

    it("preserves independent human approval for operator-authored control-plane changes", async () => {
      const f = await operatorFixture({
        controlPlanePaths: ["src/**"],
        github: {
          requiredChecks: ["test"],
          humanApprovers: ["human", "human2"],
        },
      });
      expect(f.bind()).toMatchObject({ ok: true });
      expect(f.verdict()).toMatchObject({ ok: true });
      const approval = {
        id: 100,
        user: { login: "human" },
        state: "APPROVED",
        commit_id: f.headSha,
        submitted_at: "2026-10-21T00:00:00Z",
      };
      await f.update({ reviews: [approval] });
      expect(f.cli("ship", "check", "--pr", "7")).toMatchObject({
        ok: false,
        code: "BLOCKED",
        data: { eligibleHumanApprovers: ["human2"] },
      });
      await f.update({ reviews: [{ ...approval, user: { login: "human2" } }] });
      expect(f.cli("ship", "check", "--pr", "7")).toMatchObject({ ok: true });
      await f.update({
        reviews: [
          { ...approval, user: { login: "human2" }, commit_id: f.baseSha },
        ],
      });
      expect(f.cli("ship", "enqueue", "--pr", "7", "--dry-run")).toMatchObject({
        ok: false,
        code: "BLOCKED",
      });
    }, 90_000);

    it.each([
      "No closing issue.",
      "Closes #10",
      "Closes #9\nFixes #10",
      "Closes #9, #10",
      "<!-- Closes #9 -->",
      "```\nCloses #9\n```",
      "    Closes #9",
      "Closes other/repo#9",
    ])(
      "refuses a body that does not close exactly the bound issue: %s",
      async (body) => {
        const f = await operatorFixture();
        await f.updatePr({ body });
        expect(f.bind()).toMatchObject({ ok: false, code: "BLOCKED" });
        expect((await f.readState()).comments).toEqual({});
      },
      30_000,
    );

    it("requires GitHub to confirm the sole closing reference and fails closed on unreadable references", async () => {
      const f = await operatorFixture();
      await f.update({
        closingIssues: [
          { number: 9, repository: { nameWithOwner: "owner/repo" } },
          { number: 10, repository: { nameWithOwner: "other/repo" } },
        ],
      });
      expect(f.bind("--dry-run")).toMatchObject({ ok: false, code: "BLOCKED" });
      await f.update({ closingIssues: [], moreClosingIssues: true });
      expect(f.bind()).toMatchObject({ ok: false, code: "BLOCKED" });
      await f.update({
        closingIssues: [{ unexpected: true }],
        moreClosingIssues: false,
      });
      expect(f.bind()).toMatchObject({ ok: false, code: "MALFORMED" });
      expect((await f.readState()).comments).toEqual({});
    }, 30_000);

    it("refuses non-human authors, worker authority and incomplete or forged bindings", async () => {
      const f = await operatorFixture();
      await f.updatePr({ author: "builder" });
      expect(f.bind()).toMatchObject({ ok: false, code: "UNAUTHORIZED" });
      const managed = f.runCli(
        f.repo,
        ["operate", "bind", "--issue", "9", "--pr", "7"],
        {
          ...f.tokens,
          AGENT_PIPELINE_ROLE: "builder",
        },
      );
      expect(managed).toMatchObject({ ok: false, code: "UNAUTHORIZED" });
      const { actorsByToken } = await f.readState();
      await f.update({
        actorsByToken: {
          ...actorsByToken,
          [f.tokens.HUMAN_FIXTURE_TOKEN]: "builder",
        },
      });
      expect(f.bind("--dry-run")).toMatchObject({
        ok: false,
        code: "UNAUTHORIZED",
      });
      await f.update({
        actorsByToken,
      });
      await f.updatePr({ author: "human" });
      expect(f.bind()).toMatchObject({ ok: true });
      const state = await f.readState();
      await f.update({ comments: { ...state.comments, "7": [] } });
      expect(f.cli("operate", "next-state", "9")).toMatchObject({
        ok: true,
        data: {
          next: null,
          stop: "retry-budget-unreadable",
          retryBudget: {
            state: "unreadable",
            reason: "MALFORMED: Retry history operator identity is incomplete",
          },
        },
      });
      expect(f.cli("operate", "next-state", "--pr", "7")).toMatchObject({
        ok: true,
        data: {
          next: null,
          stop: "operator must bind the pull request to its issue",
        },
      });
      expect(f.bind()).toMatchObject({ ok: true });
      const repaired = await f.readState();
      repaired.comments["7"]![0]!.user.login = "builder";
      await f.update({ comments: repaired.comments });
      expect(f.cli("review", "scope", "--pr", "7")).toMatchObject({
        ok: false,
        code: "BLOCKED",
        message: "Exactly one current trusted build identity is required",
      });
    }, 90_000);

    it("keeps a base synchronization with the operator and requires a fresh policy binding", async () => {
      const f = await operatorFixture();
      expect(f.bind()).toMatchObject({ ok: true });
      const nextBase = f.git(
        "commit-tree",
        `${f.baseSha}^{tree}`,
        "-p",
        f.baseSha,
        "-m",
        "Sibling base change",
      );
      f.git("push", "--quiet", f.remote, `${nextBase}:refs/heads/main`);
      await f.update({ baseSha: nextBase });
      expect(f.cli("operate", "next-state", "9")).toMatchObject({
        ok: true,
        data: {
          next: null,
          stop: "operator must synchronize the pull request and bind again",
        },
      });
      expect(f.cli("ship", "check", "--pr", "7")).toMatchObject({
        ok: false,
        code: "STALE",
      });
      f.git("merge", "--quiet", "--no-edit", nextBase);
      f.git("push", "--quiet", f.remote, "feature");
      await f.updatePr({ headSha: f.git("rev-parse", "HEAD") });
      expect(f.bind()).toMatchObject({
        ok: true,
        data: { operatorLane: { policySha: nextBase } },
      });
      expect(f.cli("operate", "next-state", "9")).toMatchObject({
        ok: true,
        data: { next: "reviewer" },
      });
    }, 90_000);

    it("does not take over a builder claim or let an unconfigured human bind", async () => {
      const f = await operatorFixture();
      expect(
        f.cli("claim", "acquire", "--issue", "9", "--lane-nonce", nonce),
      ).toMatchObject({ ok: true });
      expect(f.bind()).toMatchObject({
        ok: false,
        code: "CONFLICT",
        message: "Operator binding cannot take over a live builder claim",
      });
      const unconfigured = await operatorFixture({
        github: { requiredChecks: ["test"], humanApprovers: ["human2"] },
      });
      expect(unconfigured.bind()).toMatchObject({
        ok: false,
        code: "UNAUTHORIZED",
      });
      expect((await unconfigured.readState()).comments).toEqual({});
    }, 90_000);
  });
}

export function scopedCommitTests() {
  describe("real CLI local delivery: scoped commits", () => {
    it("persists inline planner input and independently checks it without a local plan file", async () => {
      const f = await fixture();
      const boardPhase = async () => {
        const state = JSON.parse(await readFile(f.statePath, "utf8")) as {
          issues: Record<string, { labels: string[] }>;
        };
        return phaseOf(classifyLane(state.issues["9"]!.labels));
      };
      const plan = {
        version: 1,
        epic: 9,
        tasks: [
          {
            id: "implementation",
            title: "Implement",
            owner: "builder",
            acceptanceCriteria: ["passes"],
            commands: ["test"],
          },
        ],
      };
      await f.update({ actor: "planner" });
      expect(f.cli("plan-epic", "inspect", "--issue", "9")).toMatchObject({
        ok: true,
        data: { plan: { state: "absent" }, approval: { state: "absent" } },
      });
      const proposed = f.cli(
        "plan-epic",
        "propose",
        "--issue",
        "9",
        "--plan-json",
        JSON.stringify(plan),
      );
      expect(proposed, JSON.stringify(proposed)).toMatchObject({ ok: true });
      expect(await boardPhase()).toBe("needs-operator");
      const artifact = proposed.data.artifact as { planDigest: string };
      expect(f.cli("plan-epic", "inspect", "--issue", "9")).toMatchObject({
        ok: true,
        data: {
          plan: {
            state: "present",
            content: plan,
            planDigest: artifact.planDigest,
          },
          approval: { state: "absent" },
          semanticReview: "not-asserted",
          policy: { commitSha: f.baseSha },
          untrusted: {
            issue: { number: 9, title: "Change file", body: "Update main" },
          },
        },
      });
      expect(
        f.cli(
          "plan-epic",
          "approve",
          "--issue",
          "9",
          "--digest",
          artifact.planDigest,
        ),
      ).toMatchObject({ code: "UNAUTHORIZED" });
      expect(f.cli("plan-epic", "check", "--issue", "9")).toMatchObject({
        code: "UNAUTHORIZED",
      });
      await f.update({ actor: "human" });
      expect(
        f.cli(
          "plan-epic",
          "approve",
          "--issue",
          "9",
          "--digest",
          artifact.planDigest,
        ),
      ).toMatchObject({ ok: true });
      expect(await boardPhase()).toBe("available");
      await f.update({ actor: "plan-checker" });
      expect(f.cli("plan-epic", "inspect", "--issue", "9")).toMatchObject({
        ok: true,
        data: {
          plan: { content: plan, planDigest: artifact.planDigest },
          approval: {
            state: "approved",
            approver: "human",
            planDigest: artifact.planDigest,
          },
          semanticReview: "not-asserted",
        },
      });
      expect(f.cli("plan-epic", "check", "--issue", "9")).toMatchObject({
        ok: true,
      });
      expect(await boardPhase()).toBe("needs-operator");
      await f.update({ actor: "human" });
      expect(
        f.cli(
          "plan-epic",
          "approve",
          "--issue",
          "9",
          "--digest",
          artifact.planDigest,
        ),
      ).toMatchObject({ ok: true });
      expect(await boardPhase()).toBe("needs-operator");
      expect(f.git("status", "--porcelain")).toBe("");
      expect(f.git("ls-files")).not.toContain("plan.json");
    }, 30_000);

    it("commits only explicitly scoped issue changes through the guarded verb", async () => {
      const f = await fixture(
        {},
        path.resolve("test/fixtures/dispatch-main.mjs"),
      );
      f.git("config", "--unset", "user.name");
      f.git("config", "--unset", "user.email");
      await writeFile(path.join(f.repo, "src/main.txt"), "changed\n");
      const commit = f.cli(
        "build",
        "commit",
        "--issue",
        "9",
        "--lane-nonce",
        nonce,
        "--paths",
        "src/main.txt",
        "--message",
        "Implement issue 9",
      );
      expect(commit, JSON.stringify(commit)).toMatchObject({
        ok: true,
        data: { format: { state: "not-configured" } },
      });
      expect(f.git("status", "--porcelain")).toBe("");
      expect(f.git("show", "HEAD:src/main.txt")).toBe("changed");
      expect(f.git("show", "-s", "--format=%an <%ae>|%cn <%ce>", "HEAD")).toBe(
        "builder <12345+builder@users.noreply.github.com>|builder <12345+builder@users.noreply.github.com>",
      );
      expect(
        f.cli("build", "push", "--issue", "9", "--lane-nonce", nonce),
      ).toMatchObject({ ok: true });
      expect(
        f.git("ls-remote", "origin", "refs/heads/feature").split(/\s+/)[0],
      ).toBe(f.git("rev-parse", "HEAD"));
    }, 30_000);

    it("reports MOVED when the trusted base is newer than the local object store, then syncs", async () => {
      const f = await fixture();
      await writeFile(path.join(f.repo, "src/main.txt"), "changed\n");
      expect(
        f.cli(
          "build",
          "commit",
          "--issue",
          "9",
          "--lane-nonce",
          nonce,
          "--paths",
          "src/main.txt",
          "--message",
          "Implement issue 9",
        ),
      ).toMatchObject({ ok: true });
      const remoteOnly = f.git(
        "-C",
        f.remote,
        "-c",
        "user.name=GitHub",
        "-c",
        "user.email=github@example.invalid",
        "commit-tree",
        `${f.baseSha}^{tree}`,
        "-p",
        f.baseSha,
        "-m",
        "Advance main on GitHub only",
      );
      f.git("-C", f.remote, "update-ref", "refs/heads/main", remoteOnly);
      await f.update({ baseSha: remoteOnly });
      expect(() =>
        f.git("rev-parse", "--verify", "--quiet", `${remoteOnly}^{commit}`),
      ).toThrow();
      const push = f.cli(
        "build",
        "push",
        "--issue",
        "9",
        "--lane-nonce",
        nonce,
      );
      expect(push, JSON.stringify(push)).toMatchObject({
        ok: false,
        code: "MOVED",
        message: "Builder head is not descended from trusted policy SHA",
      });
      const synced = f.cli(
        "build",
        "sync",
        "--issue",
        "9",
        "--lane-nonce",
        nonce,
      );
      expect(synced, JSON.stringify(synced)).toMatchObject({ ok: true });
      expect(
        f.cli("build", "push", "--issue", "9", "--lane-nonce", nonce),
      ).toMatchObject({ ok: true });
      expect(f.git("merge-base", "--is-ancestor", remoteOnly, "HEAD")).toBe("");
    }, 30_000);
  });
}

export function formatterTests() {
  describe("real CLI local delivery: formatting", () => {
    it("formats only explicit files before staging and reports rewrites without inheriting secrets", async () => {
      const argv = [
        process.execPath,
        "-e",
        "const fs=require('node:fs');if(Object.keys(process.env).some(name=>/TOKEN|SECRET|API_KEY/.test(name)))throw Error('unsafe environment');for(const file of process.argv.slice(1)){const before=fs.readFileSync(file,'utf8');const after=before.trim()+'\\n';if(before!==after)fs.writeFileSync(file,after)}",
      ];
      const f = await fixture(
        { formatOnCommit: { run: argv, timeoutSeconds: 30 } },
        path.resolve("test/fixtures/dispatch-main.mjs"),
      );
      await writeFile(path.join(f.repo, "src/main.txt"), "  changed  \n");
      await writeFile(path.join(f.repo, "--help.txt"), "already formatted\n");
      const commit = f.runCli(
        f.repo,
        [
          "build",
          "commit",
          "--issue",
          "9",
          "--lane-nonce",
          nonce,
          "--paths",
          "src/main.txt,--help.txt",
          "--message",
          "Format scoped changes",
        ],
        { FORMAT_SECRET: "formatter-must-not-inherit-this" },
      );
      expect(commit, JSON.stringify(commit)).toMatchObject({
        ok: true,
        data: {
          paths: ["--help.txt", "src/main.txt"],
          format: {
            state: "completed",
            argv: [...argv, "./--help.txt", "./src/main.txt"],
            rewritten: ["src/main.txt"],
          },
        },
      });
      expect(f.git("show", "HEAD:src/main.txt")).toBe("changed");
      expect(f.git("show", "HEAD:--help.txt")).toBe("already formatted");
      expect(f.git("status", "--porcelain")).toBe("");
      const verified = f.cli(
        "verify",
        "commands",
        "--issue",
        "9",
        "--lane-nonce",
        nonce,
      );
      expect(verified, JSON.stringify(verified)).toMatchObject({
        ok: true,
        data: { evidence: { commands: [{ name: "test" }] } },
      });
      expect(
        (verified.data.evidence as { commands: unknown[] }).commands,
      ).toHaveLength(1);
    }, 30_000);

    it("uses only the trusted formatter declaration, not the edited worktree adapter", async () => {
      const f = await fixture(
        {},
        path.resolve("test/fixtures/dispatch-main.mjs"),
      );
      const config = testConfig({
        formatOnCommit: {
          run: [process.execPath, "-e", "process.exit(7)"],
          timeoutSeconds: 30,
        },
      });
      await writeFile(
        path.join(f.repo, ".agent-pipeline.yml"),
        configToYaml(config),
      );
      const commit = f.cli(
        "build",
        "commit",
        "--issue",
        "9",
        "--lane-nonce",
        nonce,
        "--paths",
        ".agent-pipeline.yml",
        "--message",
        "Declare future formatting",
      );
      expect(commit, JSON.stringify(commit)).toMatchObject({
        ok: true,
        data: { format: { state: "not-configured" } },
      });
      expect(f.git("status", "--porcelain")).toBe("");
    }, 30_000);

    it("refuses a failed formatter with bounded diagnostics before staging", async () => {
      const argv = [
        process.execPath,
        "-e",
        "process.stdout.write('o'.repeat(5000));process.stderr.write('e'.repeat(5000)+'format error');process.exit(7)",
      ];
      const f = await fixture(
        { formatOnCommit: { run: argv, timeoutSeconds: 30 } },
        path.resolve("test/fixtures/dispatch-main.mjs"),
      );
      await writeFile(path.join(f.repo, "src/main.txt"), "changed\n");
      const before = f.git("rev-parse", "HEAD");
      const failed = f.cli(
        "build",
        "commit",
        "--issue",
        "9",
        "--lane-nonce",
        nonce,
        "--paths",
        "src/main.txt",
        "--message",
        "Refused formatting",
      );
      expect(failed).toMatchObject({
        ok: false,
        code: "COMMAND_FAILED",
        data: {
          argv: [...argv, "./src/main.txt"],
          exitCode: 7,
          timedOut: false,
        },
      });
      expect(String(failed.data.outputDigest)).toMatch(/^[0-9a-f]{64}$/);
      expect(String(failed.data.stdoutTail)).toHaveLength(2_048);
      expect(String(failed.data.stderrTail)).toHaveLength(2_048);
      expect(String(failed.data.stderrTail).endsWith("format error")).toBe(
        true,
      );
      expect(f.git("rev-parse", "HEAD")).toBe(before);
      expect(f.git("diff", "--cached")).toBe("");
      expect(await readFile(path.join(f.repo, "src/main.txt"), "utf8")).toBe(
        "changed\n",
      );
    }, 30_000);

    it("refuses a timed-out formatter before staging", async () => {
      const f = await fixture(
        {
          formatOnCommit: {
            run: [
              process.execPath,
              "-e",
              "process.stderr.write('format stalled');setInterval(()=>{},1000)",
            ],
            timeoutSeconds: 1,
          },
        },
        path.resolve("test/fixtures/dispatch-main.mjs"),
      );
      await writeFile(path.join(f.repo, "src/main.txt"), "changed\n");
      const before = f.git("rev-parse", "HEAD");
      expect(
        f.cli(
          "build",
          "commit",
          "--issue",
          "9",
          "--lane-nonce",
          nonce,
          "--paths",
          "src/main.txt",
          "--message",
          "Refused timeout",
        ),
      ).toMatchObject({
        ok: false,
        code: "COMMAND_FAILED",
        data: { timedOut: true, stderrTail: "format stalled" },
      });
      expect(f.git("rev-parse", "HEAD")).toBe(before);
      expect(f.git("diff", "--cached")).toBe("");
    }, 30_000);

    it.each([
      "tracked",
      "untracked",
      "new ignored",
      "existing ignored",
      "leading whitespace",
    ])(
      "refuses out-of-scope formatter writes to %s files without staging or discarding them",
      async (kind) => {
        const outside =
          kind === "tracked"
            ? "src/main.txt"
            : kind === "untracked"
              ? "src/outside.txt"
              : kind === "leading whitespace"
                ? " outside.txt"
                : "ignored.txt";
        const f = await fixture(
          {
            formatOnCommit: {
              run: [
                process.execPath,
                "-e",
                `require('node:fs').writeFileSync(${JSON.stringify(outside)},'outside\\n')`,
              ],
              timeoutSeconds: 30,
            },
          },
          path.resolve("test/fixtures/dispatch-main.mjs"),
        );
        await writeFile(path.join(f.repo, ".gitignore"), "ignored.txt\n");
        f.git("add", ".gitignore");
        f.git("commit", "--quiet", "-m", "Ignore formatter fixture");
        if (kind === "existing ignored")
          await writeFile(path.join(f.repo, outside), "ignored before\n");
        await writeFile(
          path.join(f.repo, "src/feature.txt"),
          "issue changes\n",
        );
        const before = f.git("rev-parse", "HEAD");
        expect(
          f.cli(
            "build",
            "commit",
            "--issue",
            "9",
            "--lane-nonce",
            nonce,
            "--paths",
            "src/feature.txt",
            "--message",
            "Refuse unscoped formatter",
          ),
        ).toMatchObject({
          ok: false,
          code: "BLOCKED",
          data: { outside: [outside] },
        });
        expect(f.git("rev-parse", "HEAD")).toBe(before);
        expect(f.git("diff", "--cached")).toBe("");
        expect(await readFile(path.join(f.repo, outside), "utf8")).toBe(
          "outside\n",
        );
        expect(
          await readFile(path.join(f.repo, "src/feature.txt"), "utf8"),
        ).toBe("issue changes\n");
      },
      30_000,
    );

    it("skips deleted inputs and commits deletion-only changes without running the formatter", async () => {
      const f = await fixture(
        {
          formatOnCommit: {
            run: [process.execPath, "-e", "process.exit(7)"],
            timeoutSeconds: 30,
          },
        },
        path.resolve("test/fixtures/dispatch-main.mjs"),
      );
      await unlink(path.join(f.repo, "src/main.txt"));
      expect(
        f.cli(
          "build",
          "commit",
          "--issue",
          "9",
          "--lane-nonce",
          nonce,
          "--paths",
          "src/main.txt",
          "--message",
          "Delete source",
        ),
      ).toMatchObject({
        ok: true,
        data: { format: { state: "skipped", rewritten: [] } },
      });
      expect(f.git("status", "--porcelain")).toBe("");
      expect(f.git("ls-files")).not.toContain("src/main.txt");
    }, 30_000);

    it("refuses a formatter-moved head before staging issue changes", async () => {
      const f = await fixture(
        {
          formatOnCommit: {
            run: [
              process.execPath,
              "-e",
              "require('node:child_process').execFileSync('git',['commit','--allow-empty','--quiet','-m','formatter changed head'])",
            ],
            timeoutSeconds: 30,
          },
        },
        path.resolve("test/fixtures/dispatch-main.mjs"),
      );
      await writeFile(path.join(f.repo, "src/main.txt"), "changed\n");
      const before = f.git("rev-parse", "HEAD");
      expect(
        f.cli(
          "build",
          "commit",
          "--issue",
          "9",
          "--lane-nonce",
          nonce,
          "--paths",
          "src/main.txt",
          "--message",
          "Refused moved head",
        ),
      ).toMatchObject({ ok: false, code: "STALE" });
      expect(f.git("rev-parse", "HEAD")).not.toBe(before);
      expect(f.git("show", "HEAD:src/main.txt")).toBe("base");
      expect(f.git("diff", "--cached")).toBe("");
      expect(await readFile(path.join(f.repo, "src/main.txt"), "utf8")).toBe(
        "changed\n",
      );
    }, 30_000);

    it("refuses symlink targets rather than formatting outside the worktree", async () => {
      const f = await fixture(
        {
          formatOnCommit: {
            run: [
              process.execPath,
              "-e",
              "require('node:fs').writeFileSync(process.argv[1],'rewritten')",
            ],
            timeoutSeconds: 30,
          },
        },
        path.resolve("test/fixtures/dispatch-main.mjs"),
      );
      const outside = path.join(f.home, "private.txt");
      await writeFile(outside, "preserved\n");
      await symlink(outside, path.join(f.repo, "src/link.txt"));
      const before = f.git("rev-parse", "HEAD");
      expect(
        f.cli(
          "build",
          "commit",
          "--issue",
          "9",
          "--lane-nonce",
          nonce,
          "--paths",
          "src/link.txt",
          "--message",
          "Refused symlink",
        ),
      ).toMatchObject({
        ok: false,
        code: "BLOCKED",
        data: { path: "src/link.txt" },
      });
      expect(await readFile(outside, "utf8")).toBe("preserved\n");
      expect(f.git("rev-parse", "HEAD")).toBe(before);
      expect(f.git("diff", "--cached")).toBe("");
    }, 30_000);
  });
}

export function publicationTests() {
  describe("real CLI local delivery: publication", () => {
    it("keeps renewed claims valid through verification, publication and review preparation", async () => {
      const f = await fixture();
      await writeFile(path.join(f.repo, "src/main.txt"), "changed\n");
      f.git("add", "src/main.txt");
      f.git("commit", "--quiet", "-m", "fixture change");
      f.git("push", "--quiet", "origin", "feature");
      const headSha = f.git("rev-parse", "HEAD");
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(
        f.cli("claim", "renew", "--issue", "9", "--lane-nonce", nonce).ok,
      ).toBe(true);
      const evidence = path.join(f.home, "evidence.json");
      expect(
        f.cli(
          "verify",
          "commands",
          "--issue",
          "9",
          "--lane-nonce",
          nonce,
          "--output",
          evidence,
        ).ok,
      ).toBe(true);
      expect(
        f.cli(
          "build",
          "open-pr",
          "--issue",
          "9",
          "--lane-nonce",
          nonce,
          "--evidence",
          evidence,
          "--title",
          "feat: change the file",
          "--body",
          "Implementation",
          "--deviations",
          "None.",
        ).ok,
      ).toBe(true);
      await f.update({ actor: "reviewer" });
      const scope = f.cli("review", "scope", "--pr", "7");
      expect(scope, JSON.stringify(scope)).toMatchObject({ ok: true });
      expect(scope.data.rubric).toEqual(expect.any(String));
      expect(scope.data.untrusted).toMatchObject({
        issue: { number: 9, title: "Change file", body: "Update main" },
        deviations: "None.",
      });
      const commits = scope.data.commits as Array<Record<string, unknown>>;
      expect(commits.at(-1)).toMatchObject({
        sha: headSha,
        author: { login: "builder" },
      });
      expect(commits.at(-1)?.parents).toHaveLength(1);
      expect(commits.at(-1)?.subject).not.toBe("");
      f.git("switch", "--quiet", "main");
      const prepared = f.cli(
        "review",
        "prepare",
        "--pr",
        "7",
        "--sha",
        headSha,
      );
      expect(prepared, JSON.stringify(prepared)).toMatchObject({ ok: true });
      expect(f.git("branch", "--show-current")).toBe("main");
      expect(f.git("status", "--porcelain")).toBe("");
    }, 30_000);

    it("refuses a pull request the installed policy would reject before calling GitHub", async () => {
      const f = await fixture();
      await writeFile(path.join(f.repo, "src/main.txt"), "changed\n");
      f.git("add", "src/main.txt");
      f.git("commit", "--quiet", "-m", "fixture change");
      f.git("push", "--quiet", "origin", "feature");
      const evidence = path.join(f.home, "evidence.json");
      expect(
        f.cli(
          "verify",
          "commands",
          "--issue",
          "9",
          "--lane-nonce",
          nonce,
          "--output",
          evidence,
        ).ok,
      ).toBe(true);
      const openPr = (title: string, deviations: string) =>
        f.cli(
          "build",
          "open-pr",
          "--issue",
          "9",
          "--lane-nonce",
          nonce,
          "--evidence",
          evidence,
          "--title",
          title,
          "--body",
          "Implementation",
          "--deviations",
          deviations,
        );
      const before = await readFile(f.statePath, "utf8");
      expect(openPr("Change the file", "None.")).toMatchObject({
        code: "INVALID_INPUT",
      });
      expect(
        openPr("feat: change the file", "- Skipped a test because it is slow."),
      ).toMatchObject({ code: "INVALID_INPUT" });
      expect(await readFile(f.statePath, "utf8")).toBe(before);
    }, 30_000);

    it("rejects unscoped edits, default-branch commits and verification that dirties its input", async () => {
      const f = await fixture({
        commands: {
          test: {
            run: [
              process.execPath,
              "-e",
              "require('node:fs').appendFileSync('src/main.txt','changed by test')",
            ],
            required: true,
            timeoutSeconds: 30,
            when: "always",
            paths: ["**"],
          },
        },
      });
      await writeFile(path.join(f.repo, "src/main.txt"), "changed\n");
      await writeFile(path.join(f.repo, "unrelated.txt"), "other issue\n");
      expect(
        f.cli(
          "build",
          "commit",
          "--issue",
          "9",
          "--lane-nonce",
          nonce,
          "--paths",
          "src/main.txt",
          "--message",
          "Change",
        ),
      ).toMatchObject({ code: "BLOCKED" });
      expect(f.git("rev-parse", "HEAD")).toBe(f.baseSha);
      f.git("add", ".");
      f.git("commit", "--quiet", "-m", "fixture");
      expect(
        f.cli("verify", "commands", "--issue", "9", "--lane-nonce", nonce),
      ).toMatchObject({ code: "DIRTY" });
      f.git("restore", "src/main.txt");
      f.git("switch", "--quiet", "main");
      await writeFile(path.join(f.repo, "src/main.txt"), "forbidden\n");
      expect(
        f.cli(
          "build",
          "commit",
          "--issue",
          "9",
          "--lane-nonce",
          nonce,
          "--paths",
          "src/main.txt",
          "--message",
          "No",
        ),
      ).toMatchObject({ code: "BLOCKED" });
    }, 30_000);

    it("recovers interrupted publication and derives linked issue and closed PR routing", async () => {
      const f = await fixture();
      await writeFile(path.join(f.repo, "src/main.txt"), "change\n");
      f.git("add", "src/main.txt");
      f.git("commit", "--quiet", "-m", "fixture");
      f.git("push", "--quiet", "origin", "feature");
      const evidence = path.join(f.home, "evidence.json");
      expect(
        f.cli(
          "verify",
          "commands",
          "--issue",
          "9",
          "--lane-nonce",
          nonce,
          "--output",
          evidence,
        ).ok,
      ).toBe(true);
      await f.update({ failVerification: true });
      const args = [
        "build",
        "open-pr",
        "--issue",
        "9",
        "--lane-nonce",
        nonce,
        "--evidence",
        evidence,
        "--title",
        "feat: change the file",
        "--body",
        "Work",
        "--deviations",
        "None.",
      ];
      expect(f.cli(...args).ok).toBe(false);
      const partialState = JSON.parse(await readFile(f.statePath, "utf8")) as {
        sequence: number;
        prs: Record<string, { body: string }>;
        comments: Record<
          string,
          Array<{
            id: number;
            body: string;
            created_at: string;
            user: { login: string };
          }>
        >;
      };
      const identity = decodeArtifact(
        partialState.prs["7"]!.body,
        "build-record",
      );
      partialState.comments["7"] = [
        {
          id: ++partialState.sequence,
          body: encodeArtifact("build-record", identity),
          created_at: new Date().toISOString(),
          user: { login: "builder" },
        },
      ];
      await f.update({
        comments: partialState.comments,
        sequence: partialState.sequence,
      });
      expect(f.cli(...args)).toMatchObject({ ok: true });
      const routed = f.cli("operate", "next-state", "9");
      expect(routed, JSON.stringify(routed)).toMatchObject({
        ok: true,
        data: {
          target: { kind: "pull-request", number: 7, issue: 9 },
          next: "reviewer",
          stop: null,
        },
      });
      const state = JSON.parse(await readFile(f.statePath, "utf8")) as {
        prs: Record<
          string,
          { state: string; merged_at?: string; merge_commit_sha?: string }
        >;
      };
      state.prs["7"]!.state = "closed";
      state.prs["7"]!.merged_at = new Date().toISOString();
      state.prs["7"]!.merge_commit_sha = f.git("rev-parse", "HEAD");
      await f.update({ prs: state.prs });
      expect(f.cli("operate", "next-state", "7")).toMatchObject({
        ok: true,
        data: { next: null, stop: "pull request is merged" },
      });
    }, 30_000);

    it("reacquires an expired claimed issue and does not let a triager assert shipping", async () => {
      const f = await fixture();
      const state = JSON.parse(await readFile(f.statePath, "utf8")) as {
        comments: Record<string, Array<{ body: string; created_at: string }>>;
      };
      const comment = state.comments["9"]![0]!;
      const claim = decodeArtifact(comment.body, "claim")!;
      const createdAt = new Date(Date.now() - 30 * 60_000).toISOString();
      comment.created_at = createdAt;
      comment.body = encodeArtifact("claim", {
        ...claim,
        createdAt,
        expiresAt: new Date(Date.parse(createdAt) + 15 * 60_000).toISOString(),
      });
      await f.update({ comments: state.comments });
      const abandoned = f.cli("claim", "status", "--issue", "9");
      expect(typeof abandoned.data.now).toBe("string");
      expect(abandoned).toMatchObject({
        ok: true,
        data: {
          abandoned: true,
          lapsed: [{ live: false, remainingSeconds: 0 }],
        },
      });
      expect(
        f.cli("claim", "acquire", "--issue", "9", "--lane-nonce", nonce),
      ).toMatchObject({ ok: true });
      await f.update({ actor: "triager" });
      expect(
        f.cli("triage", "apply", "--issue", "9", "--state", "merged"),
      ).toMatchObject({ code: "UNAUTHORIZED" });
    }, 30_000);

    it("reports claim liveness from the CLI clock for live and released claims", async () => {
      const f = await fixture();
      const live = f.cli("claim", "status", "--issue", "9");
      expect(typeof live.data.now).toBe("string");
      expect(live).toMatchObject({
        ok: true,
        data: {
          winner: { laneNonce: nonce, live: true },
          contenders: [],
          lapsed: [],
        },
      });
      const winner = live.data.winner as {
        expiresAt: string;
        remainingSeconds: number;
      };
      expect(winner.remainingSeconds).toBeGreaterThan(0);
      expect(winner.remainingSeconds).toBe(
        Math.floor(
          (Date.parse(winner.expiresAt) - Date.parse(String(live.data.now))) /
            1_000,
        ),
      );

      expect(
        f.cli("claim", "release", "--issue", "9", "--lane-nonce", nonce),
      ).toMatchObject({ ok: true });
      const released = f.cli("claim", "status", "--issue", "9");
      expect(typeof released.data.now).toBe("string");
      expect(released).toMatchObject({
        ok: true,
        data: {
          contenders: [],
          lapsed: [],
          released: [{ laneNonce: nonce, live: false, remainingSeconds: 0 }],
          abandoned: false,
        },
      });
      expect(released.data.winner).toBeUndefined();
    }, 30_000);

    it("lets a triager self-correct an invalid state from structured allowed states", async () => {
      const f = await fixture();
      const state = JSON.parse(await readFile(f.statePath, "utf8")) as {
        issues: Record<string, { labels: string[] }>;
      };
      state.issues["9"]!.labels = ["status:needs-triage"];
      await f.update({ actor: "triager", issues: state.issues });

      const guessed = f.cli(
        "triage",
        "apply",
        "--issue",
        "9",
        "--state",
        "ready",
      );
      expect(guessed).toMatchObject({
        ok: false,
        code: "INVALID_INPUT",
        data: {
          state: "ready",
          allowedStates: ["ready-for-agent", "ready-for-human", "parked"],
          fromStates: ["needs-triage"],
        },
      });
      const corrected = (guessed.data.allowedStates as string[])[0]!;
      expect(
        f.cli("triage", "apply", "--issue", "9", "--state", corrected),
      ).toMatchObject({
        ok: true,
        data: { from: "needs-triage", to: "ready-for-agent" },
      });
      expect(
        f.cli("triage", "apply", "--issue", "9", "--state", "parked"),
      ).toMatchObject({
        ok: false,
        code: "UNAUTHORIZED",
        data: { current: "ready-for-agent", fromStates: ["needs-triage"] },
      });
    }, 30_000);
  });
}

export function deploymentTests() {
  describe("real CLI local delivery: deployment", () => {
    it("binds release approval to independently healthy merged deployments, not PR head assertions", async () => {
      const f = await fixture({
        deployment: {
          environment: "production",
          trustedActors: ["deployment-app"],
          evidenceChecks: ["package-attestation"],
          healthChecks: ["smoke"],
        },
      });
      const mergeSha = f.baseSha;
      const headSha = "a".repeat(40);
      const evidenceCheck = {
        id: 100,
        name: "package-attestation",
        status: "completed",
        conclusion: "success",
      };
      const healthCheck = {
        id: 10,
        name: "smoke",
        status: "completed",
        conclusion: "success",
      };
      const artifactId = `sha256:${"f".repeat(64)}`;
      await f.update({
        actor: "deployer",
        prs: {
          "7": {
            number: 7,
            title: "Merged",
            body: "",
            state: "closed",
            headSha,
            merged_at: new Date().toISOString(),
            merge_commit_sha: mergeSha,
          },
        },
        deployments: [
          {
            id: 20,
            sha: mergeSha,
            environment: "production",
            creator: { login: "deployment-app" },
            payload: { artifactId },
          },
        ],
        deploymentStatuses: [
          {
            id: 30,
            state: "success",
            environment: "production",
            creator: { login: "deployment-app" },
          },
        ],
        checks: [
          { id: 10, name: "smoke", status: "completed", conclusion: "success" },
        ],
        checksBySha: {
          [headSha]: [],
          [mergeSha]: [healthCheck, evidenceCheck],
        },
      });
      expect(f.cli("deploy", "check", "--pr", "7")).toMatchObject({
        code: "BLOCKED",
        data: {
          missing: ["package-attestation"],
          sha: headSha,
          scope: "pull-request-head",
        },
      });
      expect(f.cli("deploy", "record", "--pr", "7")).toMatchObject({
        code: "BLOCKED",
      });
      await f.update({
        checksBySha: {
          [headSha]: [evidenceCheck],
          [mergeSha]: [healthCheck],
        },
      });
      expect(f.cli("deploy", "record", "--pr", "7")).toMatchObject({
        ok: true,
        data: {
          artifact: { version: 2, sha: mergeSha, deploymentId: 20, artifactId },
        },
      });
      expect(f.cli("release", "check", "--pr", "7")).toMatchObject({
        code: "BLOCKED",
      });
      await f.update({ actor: "human" });
      expect(f.cli("release", "authorize", "--pr", "7")).toMatchObject({
        ok: true,
      });
      expect(f.cli("release", "check", "--pr", "7")).toMatchObject({
        ok: true,
      });
      for (const evidenceRuns of [
        [],
        [evidenceCheck, { ...evidenceCheck, id: 101, conclusion: "failure" }],
        [
          evidenceCheck,
          {
            ...evidenceCheck,
            id: 101,
            status: "in_progress",
            conclusion: null,
          },
        ],
      ]) {
        await f.update({
          checksBySha: {
            [headSha]: evidenceRuns,
            [mergeSha]: [healthCheck, evidenceCheck],
          },
        });
        for (const [group, action] of [
          ["deploy", "check"],
          ["release", "check"],
          ["release", "authorize"],
        ]) {
          expect(f.cli(group!, action!, "--pr", "7")).toMatchObject({
            code: "BLOCKED",
            data: {
              missing: ["package-attestation"],
              sha: headSha,
              scope: "pull-request-head",
            },
          });
        }
      }
      await f.update({
        checksBySha: {
          [headSha]: [evidenceCheck, healthCheck],
          [mergeSha]: [evidenceCheck],
        },
      });
      expect(f.cli("deploy", "check", "--pr", "7")).toMatchObject({
        code: "BLOCKED",
        data: { missing: ["smoke"], sha: mergeSha, scope: "merged-commit" },
      });
      await f.update({
        checksBySha: {
          [headSha]: [evidenceCheck],
          [mergeSha]: [healthCheck],
        },
      });
      expect(f.cli("deploy", "check", "--pr", "7")).toMatchObject({
        ok: true,
        data: {
          evidence: ["package-attestation", "smoke"],
          checkScopes: {
            evidence: { sha: headSha, names: ["package-attestation"] },
            health: { sha: mergeSha, names: ["smoke"] },
          },
        },
      });
      expect(f.cli("release", "check", "--pr", "7")).toMatchObject({
        ok: true,
      });
      await f.update({
        deploymentStatuses: [
          {
            id: 31,
            state: "success",
            environment: "production",
            creator: { login: "deployment-app" },
          },
        ],
      });
      expect(f.cli("release", "check", "--pr", "7")).toMatchObject({
        code: "BLOCKED",
      });
      expect(f.cli("release", "authorize", "--pr", "7")).toMatchObject({
        ok: true,
      });
      await f.update({
        deployments: [
          {
            id: 21,
            sha: mergeSha,
            environment: "production",
            creator: { login: "deployment-app" },
            payload: { artifactId: `sha256:${"e".repeat(64)}` },
          },
        ],
      });
      expect(f.cli("release", "check", "--pr", "7")).toMatchObject({
        code: "BLOCKED",
      });
      expect(f.cli("release", "authorize", "--pr", "7")).toMatchObject({
        ok: true,
      });
      await f.update({
        deploymentStatuses: [
          {
            id: 31,
            state: "failure",
            environment: "production",
            creator: { login: "deployment-app" },
          },
        ],
      });
      expect(f.cli("release", "check", "--pr", "7")).toMatchObject({
        code: "BLOCKED",
      });
      expect(
        f.cli("release", "authorize", "--pr", "7", "--decision", "revoke"),
      ).toMatchObject({ ok: true });
    }, 60_000);
  });
}

const plan = {
  version: 1,
  epic: 9,
  tasks: [
    {
      id: "first",
      title: "First part",
      owner: "builder",
      dependsOn: [],
      acceptanceCriteria: ["first works"],
      commands: ["test"],
    },
    {
      id: "second",
      title: "Second part",
      owner: "builder",
      dependsOn: ["first"],
      acceptanceCriteria: ["second works"],
      commands: ["test"],
    },
  ],
};
const branch = `agent-pipeline/issue-9-${nonce.slice(0, 8)}`;

async function epicFixture() {
  const f = await fixture({}, bin, false);
  const state = JSON.parse(await readFile(f.statePath, "utf8")) as {
    issues: Record<string, Record<string, unknown>>;
  };
  await f.update({
    issues: {
      ...state.issues,
      "9": {
        ...state.issues["9"],
        title: "Epic",
        labels: ["status:ready-for-agent", "type:epic"],
      },
      "5": {
        number: 5,
        title: "Single issue",
        body: "Not part of any epic",
        state: "open",
        labels: ["status:ready-for-agent"],
      },
    },
  });
  const as = async (actor: string) => await f.update({ actor });
  const labels = async (issue: number) =>
    (
      JSON.parse(await readFile(f.statePath, "utf8")) as {
        issues: Record<string, { labels: string[] }>;
      }
    ).issues[String(issue)]!.labels;
  const approvePlan = async (
    content: unknown,
    between: (stage: "proposed" | "approved") => Promise<void> = async () => {},
  ) => {
    await as("planner");
    const proposed = f.cli(
      "plan-epic",
      "propose",
      "--issue",
      "9",
      "--plan-json",
      JSON.stringify(content),
    );
    expect(proposed, JSON.stringify(proposed)).toMatchObject({ ok: true });
    const { planDigest } = proposed.data.artifact as { planDigest: string };
    await between("proposed");
    await as("human");
    expect(
      f.cli("plan-epic", "approve", "--issue", "9", "--digest", planDigest),
    ).toMatchObject({ ok: true });
    await between("approved");
    await as("plan-checker");
    expect(f.cli("plan-epic", "check", "--issue", "9")).toMatchObject({
      ok: true,
    });
    return planDigest;
  };
  const next = (issue: number) =>
    f.cli("operate", "next-state", "--issue", String(issue));
  const range = (issue: number, base: string, head: string) => [
    "--issue",
    String(issue),
    "--branch",
    branch,
    "--base",
    base,
    "--head",
    head,
  ];
  const buildChild = async (
    issue: number,
    base: string,
    file: string,
    content = `${file}\n`,
  ) => {
    await as("builder");
    const claimed = f.cli(
      "claim",
      "acquire",
      "--issue",
      String(issue),
      "--lane-nonce",
      nonce,
    );
    expect(claimed, JSON.stringify(claimed)).toMatchObject({ ok: true });
    await writeFile(path.join(f.repo, file), content);
    expect(
      f.cli(
        "build",
        "commit",
        "--issue",
        String(issue),
        "--lane-nonce",
        nonce,
        "--paths",
        file,
        "--message",
        `Build ${file}`,
      ),
    ).toMatchObject({ ok: true });
    const evidence = path.join(f.home, `evidence-${issue}.json`);
    const verified = f.cli(
      "verify",
      "commands",
      "--issue",
      String(issue),
      "--lane-nonce",
      nonce,
      "--base",
      base,
      "--branch",
      branch,
      "--output",
      evidence,
    );
    expect(verified, JSON.stringify(verified)).toMatchObject({ ok: true });
    const written = f.cli(
      "verify",
      "write",
      "--issue",
      String(issue),
      "--evidence",
      evidence,
      "--lane-nonce",
      nonce,
    );
    expect(written, JSON.stringify(written)).toMatchObject({ ok: true });
    return f.git("rev-parse", "HEAD");
  };
  const approveRange = async (issue: number, base: string, head: string) => {
    await as("reviewer");
    const posted = f.cli(
      "review",
      "post",
      ...range(issue, base, head),
      "--namespace",
      "source",
      "--verdict",
      "approve",
      "--summary",
      "Range is right",
    );
    expect(posted, JSON.stringify(posted)).toMatchObject({ ok: true });
    await as("builder");
  };
  const openPr = (issue: number, evidence = "missing.json") =>
    f.cli(
      "build",
      "open-pr",
      "--issue",
      String(issue),
      "--lane-nonce",
      nonce,
      "--evidence",
      evidence,
      "--title",
      "feat: assemble the epic",
      "--body",
      "Assembled epic",
      "--deviations",
      "None.",
    );
  return {
    ...f,
    as,
    labels,
    approvePlan,
    next,
    range,
    buildChild,
    approveRange,
    openPr,
  };
}

export function epicAssemblyTests() {
  describe("real CLI epic assembly", () => {
    it("materializes children once and assembles one pull request that closes the epic and every child", async () => {
      const f = await epicFixture();
      const single = f.next(5);
      expect(single.data).toMatchObject({ next: "builder", stop: null });
      expect(single.data.target).toEqual({
        kind: "issue",
        number: 5,
        issue: 5,
      });

      const planDigest = await f.approvePlan(plan, async (stage) => {
        await f.as("human");
        expect(f.cli("epic", "materialize", "--epic", "9")).toMatchObject({
          code: "BLOCKED",
          message:
            stage === "proposed"
              ? "Current plan lacks human approval"
              : "Current plan lacks an independent approving plan verdict",
        });
      });
      expect(f.next(9).data).toMatchObject({
        next: null,
        stop: "epic plan approved; waiting for a human approver to run epic materialize",
      });
      for (const actor of ["planner", "builder"]) {
        await f.as(actor);
        expect(f.cli("epic", "materialize", "--epic", "9")).toMatchObject({
          code: "UNAUTHORIZED",
        });
      }
      await f.as("human");
      expect(
        f.cli("epic", "materialize", "--epic", "9", "--dry-run"),
      ).toMatchObject({
        ok: true,
        data: {
          planned: true,
          children: [
            { taskId: "first", create: true },
            { taskId: "second", create: true },
          ],
        },
      });
      const materialized = f.cli("epic", "materialize", "--epic", "9");
      expect(materialized, JSON.stringify(materialized)).toMatchObject({
        ok: true,
        data: {
          planDigest,
          children: [
            { taskId: "first", issue: 10 },
            { taskId: "second", issue: 11 },
          ],
          created: [10, 11],
          idempotent: false,
        },
      });
      expect(f.cli("epic", "materialize", "--epic", "9")).toMatchObject({
        ok: true,
        data: { created: [], idempotent: true },
      });
      expect(await f.labels(9)).toContain("status:ready-for-agent");
      expect(await f.labels(10)).toEqual(["status:ready-for-agent"]);

      expect(f.next(10).data).toMatchObject({
        next: null,
        stop: "child of epic #9; it lands inside the epic lane",
      });
      expect(f.next(9).data).toMatchObject({
        next: "builder",
        target: { epic: 9, child: 10, childBase: f.baseSha },
      });

      f.git("switch", "--quiet", "-c", branch);
      await f.as("builder");
      expect(
        f.cli("claim", "acquire", "--issue", "9", "--lane-nonce", nonce),
      ).toMatchObject({ ok: true });
      const first = await f.buildChild(10, f.baseSha, "src/first.txt");
      expect(await f.labels(10)).toEqual(["status:review"]);
      const reviewing = f.next(9).data;
      expect(reviewing).toMatchObject({
        next: "reviewer",
        target: {
          epic: 9,
          child: 10,
          range: { issue: 10, branch, baseSha: f.baseSha, headSha: first },
        },
      });
      expect(
        (reviewing.target as { range: { contentDigest: string } }).range
          .contentDigest,
      ).toMatch(/^[0-9a-f]{64}$/);

      expect(f.openPr(10)).toMatchObject({
        code: "BLOCKED",
        message: "Child of epic #9 lands inside the epic lane",
        data: { issue: 10, epic: 9, taskId: "first" },
      });
      expect(
        f.cli("build", "push", "--issue", "10", "--lane-nonce", nonce),
      ).toMatchObject({ code: "BLOCKED" });
      expect(f.openPr(9)).toMatchObject({
        code: "BLOCKED",
        data: { child: 10, cursor: f.baseSha, passed: [], code: "BLOCKED" },
      });

      await f.approveRange(10, f.baseSha, first);
      expect(f.next(9).data).toMatchObject({
        next: "builder",
        target: { epic: 9, child: 11, childBase: first },
      });
      expect(f.openPr(9)).toMatchObject({
        code: "BLOCKED",
        data: { child: 11, cursor: first, passed: [10] },
      });

      const draft = await f.buildChild(11, first, "src/second.txt");
      expect(f.next(9).data).toMatchObject({
        next: "reviewer",
        target: { child: 11, range: { baseSha: first, headSha: draft } },
      });
      await f.as("reviewer");
      expect(
        f.cli(
          "review",
          "post",
          ...f.range(11, first, draft),
          "--namespace",
          "source",
          "--verdict",
          "request-changes",
          "--summary",
          "Needs another line",
        ),
      ).toMatchObject({ ok: true });
      expect(await f.labels(11)).toEqual(["status:repair"]);
      expect(f.next(9).data).toMatchObject({
        next: "builder",
        target: { epic: 9, child: 11, childBase: first },
      });
      const second = await f.buildChild(11, first, "src/second-fix.txt");
      expect(f.git("ls-remote", f.remote, `refs/heads/${branch}`)).toBe("");
      expect(
        (JSON.parse(await readFile(f.statePath, "utf8")) as { prs?: object })
          .prs ?? {},
      ).toEqual({});
      expect(f.next(9).data).toMatchObject({
        next: "reviewer",
        target: { child: 11, range: { baseSha: first, headSha: second } },
      });
      await f.approveRange(11, first, second);

      await writeFile(path.join(f.repo, "src/extra.txt"), "extra\n");
      expect(
        f.cli(
          "build",
          "commit",
          "--issue",
          "9",
          "--lane-nonce",
          nonce,
          "--paths",
          "src/extra.txt",
          "--message",
          "Unreviewed extra",
        ),
      ).toMatchObject({ ok: true });
      expect(f.next(9).data).toMatchObject({
        next: null,
        stop: "the epic branch has commits after the last child range",
      });
      expect(f.openPr(9)).toMatchObject({
        code: "BLOCKED",
        data: {
          cursor: second,
          passed: [10, 11],
          reason: "The branch has commits after the last child range",
        },
      });
      f.git("switch", "--quiet", "--detach");
      f.git("branch", "--force", branch, second);
      f.git("switch", "--quiet", branch);

      expect(f.next(9).data).toMatchObject({
        next: "builder",
        stop: null,
        target: { epic: 9, branch },
      });
      expect(f.next(9).data.target).not.toHaveProperty("child");
      const evidence = path.join(f.home, "evidence-9.json");
      expect(
        f.cli(
          "verify",
          "commands",
          "--issue",
          "9",
          "--lane-nonce",
          nonce,
          "--output",
          evidence,
        ),
      ).toMatchObject({ ok: true });
      expect(
        f.cli("build", "push", "--issue", "9", "--lane-nonce", nonce),
      ).toMatchObject({ ok: true });
      const opened = f.openPr(9, evidence);
      expect(opened, JSON.stringify(opened)).toMatchObject({
        ok: true,
        data: {
          pr: 7,
          epic: {
            epic: 9,
            planDigest,
            links: [
              { issue: 10, taskId: "first", range: { headSha: first } },
              { issue: 11, taskId: "second", range: { headSha: second } },
            ],
          },
        },
      });
      const state = JSON.parse(await readFile(f.statePath, "utf8")) as {
        prs: Record<string, { body: string }>;
      };
      const body = state.prs["7"]!.body;
      expect(body).toContain(
        "## Issue contract\n\nCloses #9\nCloses #10\nCloses #11\n\n### Epic children",
      );
      expect(body).toContain(
        `- #10 (task \`first\`): \`${f.baseSha}..${first}\``,
      );
      expect(body).toContain("Closes #9\nCloses #10\nCloses #11");
      expect(await f.labels(10)).toEqual(["status:ready-to-ship"]);
      expect(await f.labels(11)).toEqual(["status:ready-to-ship"]);
      expect(f.next(10).data.stop).toBe(
        "child of epic #9; it lands inside the epic lane",
      );
      expect(f.next(9).data.target).toMatchObject({
        kind: "pull-request",
        number: 7,
        issue: 9,
      });

      await f.update({
        prs: {
          "7": {
            ...state.prs["7"],
            state: "closed",
            merged_at: new Date().toISOString(),
            merge_commit_sha: second,
          },
        },
      });
      await f.as("shipper");
      expect(f.cli("ship", "enqueue", "--pr", "7")).toMatchObject({
        ok: true,
        data: { merged: true, children: [10, 11] },
      });
      for (const issue of [9, 10, 11]) {
        expect(await f.labels(issue)).toContain("status:merged");
      }
    }, 180_000);
  });
}

export function epicMaterializationTests() {
  describe("real CLI epic materialization", () => {
    it("keeps a child it could not link with a human and finishes it on the rerun", async () => {
      const f = await epicFixture();
      const planDigest = await f.approvePlan(plan);
      await f.as("human");
      await f.update({ failEpicChildLink: true });
      expect(f.cli("epic", "materialize", "--epic", "9")).toMatchObject({
        ok: false,
      });
      expect(await f.labels(10)).toEqual(["status:ready-for-human"]);
      expect(f.next(10).data).toMatchObject({
        next: null,
        stop: "waiting on a human",
      });
      await f.as("builder");
      expect(
        f.cli("claim", "acquire", "--issue", "10", "--lane-nonce", nonce),
      ).toMatchObject({ ok: false });

      await f.as("human");
      expect(f.cli("epic", "materialize", "--epic", "9")).toMatchObject({
        ok: true,
        data: {
          planDigest,
          children: [
            { taskId: "first", issue: 10 },
            { taskId: "second", issue: 11 },
          ],
          created: [11],
        },
      });
      for (const issue of [10, 11]) {
        expect(await f.labels(issue)).toEqual(["status:ready-for-agent"]);
        expect(f.next(issue).data).toMatchObject({
          next: null,
          stop: "child of epic #9; it lands inside the epic lane",
        });
      }
    }, 180_000);

    it("refuses to recreate a child closed by hand until it is reopened", async () => {
      const f = await epicFixture();
      await f.approvePlan(plan);
      await f.as("human");
      expect(f.cli("epic", "materialize", "--epic", "9")).toMatchObject({
        ok: true,
      });
      const issues = async () =>
        (
          JSON.parse(await readFile(f.statePath, "utf8")) as {
            issues: Record<string, Record<string, unknown>>;
          }
        ).issues;
      const setState = async (issue: string, state: string) => {
        const current = await issues();
        await f.update({
          issues: { ...current, [issue]: { ...current[issue], state } },
        });
      };
      const count = Object.keys(await issues()).length;
      await setState("10", "closed");
      for (const dryRun of [["--dry-run"], []]) {
        expect(
          f.cli("epic", "materialize", "--epic", "9", ...dryRun),
        ).toMatchObject({
          code: "BLOCKED",
          data: { epic: 9, children: [{ taskId: "first", issue: 10 }] },
        });
      }
      expect(Object.keys(await issues())).toHaveLength(count);
      await setState("10", "open");
      expect(f.cli("epic", "materialize", "--epic", "9")).toMatchObject({
        ok: true,
        data: { created: [], idempotent: true },
      });
    }, 180_000);

    it("refuses an out-of-order chain and a child bound to a superseded plan", async () => {
      const f = await epicFixture();
      await f.approvePlan(plan);
      await f.as("human");
      expect(f.cli("epic", "materialize", "--epic", "9")).toMatchObject({
        ok: true,
      });
      f.git("switch", "--quiet", "-c", branch);
      await f.as("builder");
      expect(
        f.cli("claim", "acquire", "--issue", "9", "--lane-nonce", nonce),
      ).toMatchObject({ ok: true });
      const second = await f.buildChild(11, f.baseSha, "src/second.txt");
      const first = await f.buildChild(10, second, "src/first.txt");
      await f.approveRange(11, f.baseSha, second);
      await f.approveRange(10, second, first);
      expect(f.openPr(9)).toMatchObject({
        code: "BLOCKED",
        data: {
          child: 10,
          cursor: f.baseSha,
          passed: [],
          reason: "No trusted range for this child starts at the cursor",
        },
      });
      expect(f.next(9).data).toMatchObject({
        next: null,
        stop: "child #10 is in review without a current range on the epic branch; a human parks it and then returns it to ready-for-agent for a new range record and review",
      });

      await f.approvePlan({
        ...plan,
        tasks: plan.tasks.map((task) => ({
          ...task,
          acceptanceCriteria: [...task.acceptanceCriteria, "and is documented"],
        })),
      });
      expect(f.next(9).data).toMatchObject({
        next: null,
        stop: "epic plan approved; waiting for a human approver to run epic materialize",
      });
      await f.as("human");
      expect(f.cli("epic", "materialize", "--epic", "9")).toMatchObject({
        code: "CONFLICT",
        data: { epic: 9 },
      });
    }, 180_000);
  });
}

export function epicRangeTests() {
  describe("real CLI epic range rewriting", () => {
    it("keeps child verdicts across a rewrite that keeps every line in place and voids them when lines shift above a hunk", async () => {
      const f = await epicFixture();
      await f.approvePlan(plan);
      await f.as("human");
      expect(f.cli("epic", "materialize", "--epic", "9")).toMatchObject({
        ok: true,
      });
      f.git("switch", "--quiet", "-c", branch);
      await f.as("builder");
      expect(
        f.cli("claim", "acquire", "--issue", "9", "--lane-nonce", nonce),
      ).toMatchObject({ ok: true });
      const lines = "one\ntwo\nthree\nfour\nfive\n";
      const first = await f.buildChild(10, f.baseSha, "src/shared.txt", lines);
      const second = await f.buildChild(
        11,
        first,
        "src/shared.txt",
        `${lines}six\n`,
      );
      await f.approveRange(10, f.baseSha, first);
      await f.approveRange(11, first, second);
      const openStage = { next: "builder", stop: null, target: { epic: 9 } };
      expect(f.next(9).data).toMatchObject(openStage);

      const moveBranch = (head: string) => {
        f.git("switch", "--quiet", "--detach");
        f.git("branch", "--force", branch, head);
        f.git("switch", "--quiet", branch);
      };
      const rewrite = async (
        parent: string,
        content: string,
        message: string,
      ) => {
        f.git("switch", "--quiet", "--detach", parent);
        await writeFile(path.join(f.repo, "src/shared.txt"), content);
        f.git("add", "src/shared.txt");
        f.git("commit", "--quiet", "-m", message);
        return f.git("rev-parse", "HEAD");
      };

      const kept10 = await rewrite(f.baseSha, lines, "Rewritten first");
      const kept11 = await rewrite(kept10, `${lines}six\n`, "Rewritten second");
      expect([kept10, kept11]).not.toEqual([first, second]);
      moveBranch(kept11);
      expect(f.next(9).data).toMatchObject(openStage);
      expect(
        f.cli("review", "check", ...f.range(11, kept10, kept11)),
      ).toMatchObject({ ok: true });

      const shifted10 = await rewrite(
        f.baseSha,
        `zero\n${lines}`,
        "Shifted first",
      );
      const shifted11 = await rewrite(
        shifted10,
        `zero\n${lines}six\n`,
        "Shifted second",
      );
      moveBranch(shifted11);
      expect(f.next(9).data).toMatchObject({
        next: null,
        stop: "child #10 is in review without a current range on the epic branch; a human parks it and then returns it to ready-for-agent for a new range record and review",
      });
      expect(f.openPr(9)).toMatchObject({
        code: "BLOCKED",
        data: { child: 10, cursor: f.baseSha, passed: [] },
      });
      expect(
        f.cli("review", "check", ...f.range(11, shifted10, shifted11)),
      ).toMatchObject({ ok: false, code: "BLOCKED" });

      await f.as("human");
      expect(
        f.cli("triage", "approve", "--issue", "10", "--state", "parked"),
      ).toMatchObject({ ok: true });
      expect(f.next(9).data).toMatchObject({
        next: null,
        stop: "child #10 is waiting on a human",
      });
      expect(
        f.cli(
          "triage",
          "approve",
          "--issue",
          "10",
          "--state",
          "ready-for-agent",
        ),
      ).toMatchObject({ ok: true });
      expect(f.next(9).data).toMatchObject({
        next: "builder",
        target: { epic: 9, child: 10, childBase: f.baseSha },
      });
    }, 180_000);
  });
}

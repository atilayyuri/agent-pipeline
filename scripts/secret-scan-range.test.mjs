import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { resolveSecretScanRange } from "./secret-scan-range.mjs";

const { parse } = createRequire(
  new URL("../packages/cli/package.json", import.meta.url),
)("yaml");
const workflowSource = readFileSync(
  new URL("../.github/workflows/ci.yml", import.meta.url),
  "utf8",
);
const workflow = parse(workflowSource);
const scanner = fileURLToPath(
  new URL("./secret-scan-range.mjs", import.meta.url),
);

function fixture(t) {
  const workspace = path.join(process.cwd(), "packages/cli/test/.work");
  mkdirSync(workspace, { recursive: true });
  const root = mkdtempSync(path.join(workspace, "secret-scan-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(path.join(root, "package.json"), '{"type":"commonjs"}\n');
  mkdirSync(path.join(root, "runtime"));
  symlinkSync(process.execPath, path.join(root, "runtime/node"));
  const git = (...args) =>
    execFileSync(
      "git",
      ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args],
      { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    ).trim();
  git("init", "--quiet", "--initial-branch=main");
  git("config", "user.name", "Secret scan test");
  git("config", "user.email", "secret-scan@example.test");
  let count = 0;
  const commit = () => {
    const name = `safe-${count++}.txt`;
    writeFileSync(path.join(root, name), "Not a credential\n");
    git("add", "--", name);
    git("commit", "--quiet", "-m", name);
    return git("rev-parse", "HEAD");
  };
  const base = commit();
  const head = commit();
  return { root, git, commit, base, head };
}

const pullRequest = (base, head) => ({
  pull_request: { base: { sha: base }, head: { sha: head } },
});
const mergeGroup = (base, head) => ({
  merge_group: { base_sha: base, head_sha: head },
});
const push = (base, head) => ({
  ref: "refs/heads/main",
  before: base,
  after: head,
});

test("pull requests scan from the merge base, excluding newer base-branch commits", (t) => {
  const { root, git, commit, base, head } = fixture(t);
  git("branch", "topic", head);
  git("checkout", "--quiet", "--detach", base);
  const advancedBase = commit();
  git("checkout", "--quiet", "topic");
  const range = resolveSecretScanRange(
    "pull_request",
    pullRequest(advancedBase, head),
    root,
  );
  assert.equal(range, `${base}..${head}`);
  assert.equal(git("rev-list", range), head);
});

test("merge groups scan every grouped commit and the synthetic merge", (t) => {
  const { root, git, commit, base, head } = fixture(t);
  git("branch", "topic", head);
  git("checkout", "--quiet", "--detach", base);
  const advancedBase = commit();
  git("merge", "--quiet", "--no-ff", "topic", "-m", "Synthetic merge group");
  const merge = git("rev-parse", "HEAD");
  const range = resolveSecretScanRange(
    "merge_group",
    mergeGroup(advancedBase, merge),
    root,
  );
  assert.equal(range, `${advancedBase}..${merge}`);
  assert.deepEqual(
    new Set(git("rev-list", range).split("\n")),
    new Set([head, merge]),
  );
});

test("pushes scan the exact pushed range, including non-fast-forward updates", (t) => {
  const { root, git, commit, base, head } = fixture(t);
  assert.equal(
    resolveSecretScanRange("push", push(base, head), root),
    `${base}..${head}`,
  );
  git("checkout", "--quiet", "--detach", base);
  const replacement = commit();
  assert.equal(
    resolveSecretScanRange("push", push(head, replacement), root),
    `${head}..${replacement}`,
  );
});

for (const [eventName, event] of [
  ["pull_request", pullRequest],
  ["merge_group", mergeGroup],
  ["push", push],
]) {
  test(`${eventName} rejects unresolvable commits and empty ranges`, (t) => {
    const { root, base, head } = fixture(t);
    assert.throws(
      () =>
        resolveSecretScanRange(eventName, event("f".repeat(40), head), root),
      /Cannot resolve secret scan base or head commit/,
    );
    assert.throws(
      () =>
        resolveSecretScanRange(eventName, event(base, "f".repeat(40)), root),
      /Cannot resolve secret scan base or head commit/,
    );
    assert.throws(
      () => resolveSecretScanRange(eventName, event(head, head), root),
      /commit range is empty/,
    );
  });

  test(`${eventName} rejects unrelated history instead of guessing a base`, (t) => {
    const { root, git, commit, head } = fixture(t);
    git("checkout", "--quiet", "--orphan", "unrelated");
    const unrelated = commit();
    if (eventName === "push") {
      assert.equal(
        resolveSecretScanRange(eventName, event(head, unrelated), root),
        `${head}..${unrelated}`,
      );
    } else {
      assert.throws(
        () => resolveSecretScanRange(eventName, event(head, unrelated), root),
        /Cannot resolve merge base/,
      );
    }
  });
}

test("rejects zero, missing, malformed and option-shaped SHAs before invoking Git", () => {
  for (const value of [
    undefined,
    null,
    "0".repeat(40),
    "--all",
    "a".repeat(39),
    "a\n",
  ]) {
    assert.throws(
      () => resolveSecretScanRange("push", push(value, "a".repeat(40))),
      /nonzero base commit SHA/,
    );
    assert.throws(
      () =>
        resolveSecretScanRange(
          "pull_request",
          pullRequest("a".repeat(40), value),
        ),
      /nonzero head commit SHA/,
    );
  }
  assert.throws(
    () => resolveSecretScanRange("push", { ref: "refs/heads/other" }),
    /must target main/,
  );
  assert.throws(
    () => resolveSecretScanRange("pull_request", null),
    /base commit SHA/,
  );
  assert.throws(() => resolveSecretScanRange("schedule", {}), /Unsupported/);
});

test("requires the checkout to match the immutable event head", (t) => {
  const { root, base, head } = fixture(t);
  assert.throws(
    () => resolveSecretScanRange("push", push(head, base), root),
    /checkout does not match the event head/,
  );
});

function runRange(root, eventName, event) {
  const eventPath = path.join(root, "event.json");
  writeFileSync(eventPath, JSON.stringify(event));
  const result = spawnSync(process.execPath, [scanner], {
    cwd: root,
    env: {
      ...process.env,
      GITHUB_EVENT_NAME: eventName,
      GITHUB_EVENT_PATH: eventPath,
    },
    encoding: "utf8",
    timeout: 30_000,
  });
  if (result.error) throw result.error;
  return result;
}

test("CLI emits only a usable range on success and an error annotation on failure", (t) => {
  const { root, base, head } = fixture(t);
  const success = runRange(root, "pull_request", pullRequest(base, head));
  assert.equal(success.status, 0);
  assert.equal(success.stdout, `${base}..${head}\n`);
  assert.equal(success.stderr, "");
  for (const event of [
    pullRequest("f".repeat(40), head),
    pullRequest(head, head),
    {},
  ]) {
    const failure = runRange(root, "pull_request", event);
    assert.equal(failure.status, 1);
    assert.equal(failure.stdout, "");
    assert.match(failure.stderr, /^::error::/);
  }
});

test("malformed event payloads fail without echoing their contents", (t) => {
  const { root } = fixture(t);
  const eventPath = path.join(root, "invalid.json");
  writeFileSync(eventPath, "private malformed payload");
  const result = spawnSync(process.execPath, [scanner], {
    cwd: root,
    env: { ...process.env, GITHUB_EVENT_PATH: eventPath },
    encoding: "utf8",
    timeout: 30_000,
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.equal(
    result.stderr,
    "::error::Cannot read or parse the secret scan event payload\n",
  );
});

test("CI scans all required events with read-only permissions, pinned actions and full history", () => {
  assert.deepEqual(Object.keys(workflow.on).sort(), [
    "merge_group",
    "pull_request",
    "push",
  ]);
  assert.deepEqual(workflow.on.push.branches, ["main"]);
  const job = workflow.jobs["secret-scan"];
  assert.equal(job.name, "Secret scan");
  assert.equal(job["runs-on"], "ubuntu-24.04");
  assert.deepEqual(job.permissions, { contents: "read" });
  assert.equal(job.if, undefined);
  const actions = job.steps.filter((step) => step.uses);
  assert.equal(actions.length, 2);
  for (const action of actions) {
    assert.match(
      action.uses,
      /^actions\/(?:checkout|setup-node)@[0-9a-f]{40}$/,
    );
    assert.ok(workflowSource.includes(`${action.uses} # v`));
  }
  assert.deepEqual(actions[0].with, {
    "fetch-depth": 0,
    "persist-credentials": false,
    ref: "${{ github.event.pull_request.head.sha || github.sha }}",
  });
  assert.equal(actions[1].with["node-version"], 24);
  assert.deepEqual(workflow.jobs.required.needs, ["integrity", "secret-scan"]);
  assert.equal(workflow.jobs.required.if, "always()");
});

test("CI verifies the operator-supplied release checksum before extracting the binary", () => {
  const install = workflow.jobs["secret-scan"].steps.find(
    (step) => step.name === "Install checksum-verified gitleaks",
  ).run;
  assert.match(install, /set -Eeuo pipefail/);
  assert.match(install, /curl --fail --silent --show-error --location/);
  assert.match(
    install,
    /https:\/\/github\.com\/gitleaks\/gitleaks\/releases\/download\/v8\.30\.1\/gitleaks_8\.30\.1_linux_x64\.tar\.gz/,
  );
  assert.match(
    install,
    /551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb/,
  );
  assert.match(install, /"\$archive" \| sha256sum --check --strict/);
  assert.ok(
    install.indexOf("sha256sum --check --strict") < install.indexOf("tar -xzf"),
  );
});

test("a checksum verification failure stops installation before extraction or publication", (t) => {
  const { root } = fixture(t);
  const bin = path.join(root, "bin");
  mkdirSync(bin);
  const tools = {
    curl: 'require("node:fs").writeFileSync(process.argv[process.argv.indexOf("--output") + 1], "invalid archive");',
    sha256sum:
      'process.stdin.resume(); process.stdin.on("end", () => process.exit(1));',
    tar: 'require("node:fs").writeFileSync(process.env.TEST_EXTRACTION_MARKER, "unexpected extraction");',
  };
  for (const [name, source] of Object.entries(tools)) {
    const file = path.join(bin, name);
    writeFileSync(file, `#!${process.execPath}\n${source}\n`);
    chmodSync(file, 0o755);
  }
  const marker = path.join(root, "extracted");
  const githubEnv = path.join(root, "github-env");
  const run = workflow.jobs["secret-scan"].steps.find(
    (step) => step.name === "Install checksum-verified gitleaks",
  ).run;
  const result = spawnSync("bash", ["-c", run], {
    cwd: root,
    env: {
      ...process.env,
      PATH: `${bin}${path.delimiter}${process.env.PATH}`,
      RUNNER_TEMP: root,
      GITHUB_ENV: githubEnv,
      TEST_EXTRACTION_MARKER: marker,
    },
    encoding: "utf8",
    timeout: 30_000,
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 1);
  assert.equal(existsSync(marker), false);
  assert.equal(existsSync(githubEnv), false);
});

for (const exitCode of [0, 42, 1, 2, 127, 137]) {
  test(`CI scan handles gitleaks exit ${exitCode} without accepting failures`, (t) => {
    const { root, base, head } = fixture(t);
    mkdirSync(path.join(root, "scripts"));
    copyFileSync(scanner, path.join(root, "scripts/secret-scan-range.mjs"));
    const eventPath = path.join(root, "event.json");
    writeFileSync(eventPath, JSON.stringify(push(base, head)));
    const argsPath = path.join(root, "arguments.json");
    const binary = path.join(root, "gitleaks");
    writeFileSync(
      binary,
      `#!${process.execPath}
const { writeFileSync } = require("node:fs");
writeFileSync(process.env.TEST_ARGS_PATH, JSON.stringify(process.argv.slice(2)));
process.exit(${exitCode});
`,
    );
    chmodSync(binary, 0o755);
    const run = workflow.jobs["secret-scan"].steps.find(
      (step) => step.name === "Scan the event commit range",
    ).run;
    const result = spawnSync("bash", ["-c", run], {
      cwd: root,
      env: {
        ...process.env,
        PATH: `${path.join(root, "runtime")}${path.delimiter}${process.env.PATH}`,
        GITHUB_EVENT_NAME: "push",
        GITHUB_EVENT_PATH: eventPath,
        GITLEAKS_BIN: binary,
        TEST_ARGS_PATH: argsPath,
      },
      encoding: "utf8",
      timeout: 30_000,
    });
    if (result.error) throw result.error;
    assert.equal(result.status, exitCode === 0 ? 0 : 1, result.stderr);
    assert.deepEqual(JSON.parse(readFileSync(argsPath, "utf8")), [
      "git",
      "--redact=100",
      "--exit-code=42",
      `--log-opts=${base}..${head}`,
      ".",
    ]);
    if (exitCode === 0) {
      assert.match(result.stdout, /Secret scan passed/);
      assert.doesNotMatch(result.stdout, /::error::/);
    } else if (exitCode === 42) {
      assert.match(
        result.stdout,
        /::error::Secret scan found potential secrets \(values redacted\)/,
      );
    } else {
      assert.match(
        result.stdout,
        new RegExp(`::error::Secret scan tool failed \\(exit ${exitCode}\\)`),
      );
    }
  });
}

test("CI stops before invoking gitleaks when range resolution fails", (t) => {
  const { root, head } = fixture(t);
  mkdirSync(path.join(root, "scripts"));
  copyFileSync(scanner, path.join(root, "scripts/secret-scan-range.mjs"));
  const eventPath = path.join(root, "event.json");
  const run = workflow.jobs["secret-scan"].steps.find(
    (step) => step.name === "Scan the event commit range",
  ).run;
  for (const base of ["f".repeat(40), head]) {
    writeFileSync(eventPath, JSON.stringify(push(base, head)));
    const result = spawnSync("bash", ["-c", run], {
      cwd: root,
      env: {
        ...process.env,
        PATH: `${path.join(root, "runtime")}${path.delimiter}${process.env.PATH}`,
        GITHUB_EVENT_NAME: "push",
        GITHUB_EVENT_PATH: eventPath,
        GITLEAKS_BIN: path.join(root, "must-not-run"),
      },
      encoding: "utf8",
      timeout: 30_000,
    });
    if (result.error) throw result.error;
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /::error::/);
    assert.doesNotMatch(result.stdout, /Secret scan passed/);
    assert.doesNotMatch(result.stderr, /must-not-run/);
  }
});

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { checkLeaks } from "./check-leaks.mjs";

const macHome = (name = "person") => ["", "Users", name, "file.txt"].join("/");
const linuxHome = ["", "home", "person", "file.txt"].join("/");
const windowsHome = (separator) =>
  ["C:", "Users", "person", "file.txt"].join(separator);
const scanner = fileURLToPath(new URL("./check-leaks.mjs", import.meta.url));

function fixture(t, entries = {}) {
  const workspace = path.join(process.cwd(), "packages/cli/test/.work");
  mkdirSync(workspace, { recursive: true });
  const root = mkdtempSync(path.join(workspace, "pipeline-leaks-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  execFileSync("git", ["init", "--quiet"], { cwd: root });
  for (const [file, content] of Object.entries(entries)) {
    const target = path.join(root, file);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
  if (Object.keys(entries).length > 0) {
    execFileSync("git", ["add", "--", ...Object.keys(entries)], { cwd: root });
  }
  return root;
}

function runScanner(root) {
  const result = spawnSync(process.execPath, [scanner], {
    cwd: root,
    encoding: "utf8",
    timeout: 30_000,
  });
  if (result.error) throw result.error;
  return result;
}

for (const [name, value] of [
  ["macOS home path", macHome()],
  ["Linux home path", linuxHome],
  ["Windows profile path", windowsHome("\\")],
  ["Windows profile path", windowsHome("/")],
  ["Windows profile path", windowsHome("\\\\")],
]) {
  test(`detects ${name}: ${JSON.stringify(value)}`, (t) => {
    const root = fixture(t, { "nested/a file.txt": `Header\n${value}\n` });
    assert.deepEqual(checkLeaks(root).errors, [`nested/a file.txt:2: ${name}`]);
    const result = runScanner(root);
    assert.equal(result.status, 1);
    assert.equal(result.stderr.trim(), `nested/a file.txt:2: ${name}`);
  });
}

test("classifies a Windows file URL as Windows, not macOS", (t) => {
  const root = fixture(t, {
    "example.md": `file:///${windowsHome("/")}`,
  });
  assert.deepEqual(checkLeaks(root).errors, [
    "example.md:1: Windows profile path",
  ]);
});

for (const prefix of ["file:", "host:"]) {
  test(`classifies a macOS home path after ${prefix} as macOS, not Windows`, (t) => {
    const root = fixture(t, {
      "example.md": `${prefix}${macHome()}`,
    });
    assert.deepEqual(checkLeaks(root).errors, [
      "example.md:1: macOS home path",
    ]);
    const result = runScanner(root);
    assert.equal(result.status, 1);
    assert.equal(result.stderr.trim(), "example.md:1: macOS home path");
  });
}

test("reports every match, including fenced code and multiple matches on a line", (t) => {
  const root = fixture(t, {
    "example.md": `\`\`\`text\n${macHome()} ${macHome()}\n${linuxHome}\n\`\`\``,
  });
  const result = runScanner(root);
  assert.equal(result.status, 1);
  assert.deepEqual(result.stderr.trim().split("\n"), [
    "example.md:2: macOS home path",
    "example.md:2: macOS home path",
    "example.md:3: Linux home path",
  ]);
});

test("allows only the exact launchd placeholder in its documented file", (t) => {
  const file = "docs/operations/managed-runtime.md";
  const root = fixture(t, { [file]: macHome("you") });
  assert.deepEqual(checkLeaks(root), {
    files: 1,
    binaryFiles: 0,
    exceptions: 1,
    errors: [],
  });
  assert.equal(runScanner(root).status, 0);
  writeFileSync(path.join(root, file), macHome("you-other"));
  assert.deepEqual(checkLeaks(root).errors, [`${file}:1: macOS home path`]);
});

test("rejects the exception outside its exact file scope", (t) => {
  const root = fixture(t, {
    "docs/operations/other.md": macHome("you"),
    "other/docs/operations/managed-runtime.md": macHome("you"),
  });
  assert.deepEqual(checkLeaks(root).errors, [
    "docs/operations/other.md:1: macOS home path",
    "other/docs/operations/managed-runtime.md:1: macOS home path",
  ]);
});

test("skips NUL-containing binary files and reports the skip count", (t) => {
  const root = fixture(t, {
    "image.bin": Buffer.from(`${macHome()}\0${linuxHome}`),
    "plain.txt": "Safe content",
  });
  assert.deepEqual(checkLeaks(root), {
    files: 2,
    binaryFiles: 1,
    exceptions: 0,
    errors: [],
  });
  const result = runScanner(root);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /2 tracked files \(1 binary files skipped/);
  writeFileSync(path.join(root, "plain.txt"), linuxHome);
  const failed = runScanner(root);
  assert.equal(failed.status, 1);
  assert.match(failed.stdout, /1 binary files skipped/);
});

test("scans the whole tracked inventory, but not untracked or ignored files", (t) => {
  const root = fixture(t, {
    ".gitignore": "ignored.txt\n",
    ".config": macHome(),
    "nested/data.custom": linuxHome,
  });
  writeFileSync(path.join(root, "untracked.txt"), macHome());
  writeFileSync(path.join(root, "ignored.txt"), macHome());
  assert.deepEqual(checkLeaks(root).errors, [
    ".config:1: macOS home path",
    "nested/data.custom:1: Linux home path",
  ]);
});

test("fails closed on an empty tracked-file inventory", (t) => {
  const root = fixture(t);
  assert.throws(() => checkLeaks(root), /zero tracked files/);
  const result = runScanner(root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /zero tracked files/);
});

test("fails closed when a tracked file cannot be read", (t) => {
  const root = fixture(t, { "missing.txt": "Tracked before removal" });
  rmSync(path.join(root, "missing.txt"));
  assert.throws(() => checkLeaks(root), { code: "ENOENT" });
  const result = runScanner(root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /ENOENT.*missing\.txt/);
});

test("does not treat temporary paths or incomplete home prefixes as leaks", (t) => {
  const root = fixture(t, {
    "safe.txt": [
      "/tmp/example/file.txt",
      ["", "Users", "person"].join("/"),
      ["", "home", "person"].join("/"),
      ["C:", "Users", "person"].join("\\"),
    ].join("\n"),
  });
  assert.deepEqual(checkLeaks(root).errors, []);
});

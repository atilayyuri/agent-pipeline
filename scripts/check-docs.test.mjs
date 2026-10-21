import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { checkDocumentation, trackedMarkdown } from "./check-docs.mjs";

function fixture(t, entries = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), "pipeline-docs-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [file, text] of Object.entries(entries)) {
    const target = path.join(root, file);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, text);
  }
  return root;
}

test("resolves inline, image, reference, nested and root-relative Markdown links", async (t) => {
  const root = fixture(t, {
    "README.md": "[guide](docs/guide.md#heading)\n![image](/asset.png)",
    "docs/guide.md":
      '[root][readme]\n\n[readme]: ../README.md "title"\n\n[query](../asset.png?raw=1)',
    "asset.png": "",
  });
  const result = await checkDocumentation(root, ["README.md", "docs/guide.md"]);
  assert.equal(result.links, 4);
});

test("supports encoded paths, escapes, balanced parentheses, titles and GFM tables", async (t) => {
  const root = fixture(t, {
    "README.md": [
      "[space](<docs/with space.md>)",
      "[encoded](docs/with%20space.md)",
      "[paren](docs/a(b).md)",
      "[escaped](docs/a\\(b\\).md)",
      "",
      "| Link |",
      "| --- |",
      '| [table](docs/a(b).md "a title") |',
    ].join("\n"),
    "docs/with space.md": "",
    "docs/a(b).md": "",
  });
  assert.equal((await checkDocumentation(root, ["README.md"])).links, 5);
});

test("ignores remote URLs, fragments, code examples and comments", async (t) => {
  const root = fixture(t, {
    "README.md": [
      "[web](https://example.invalid/missing)",
      "[mail](mailto:somebody@example.invalid)",
      "[network](//example.invalid/missing)",
      "[heading](#heading)",
      "`[code](missing.md)`",
      "```md",
      "[fence](missing.md)",
      "```",
      "    [indented](missing.md)",
      "<!-- [comment](missing.md) -->",
    ].join("\n"),
  });
  assert.equal((await checkDocumentation(root, ["README.md"])).links, 0);
});

for (const markdown of [
  "[dead](missing.md)",
  "![dead](missing.png)",
  "[dead][ref]\n\n[ref]: missing.md",
  "[dead](missing.md?raw=1#heading)",
]) {
  test(`rejects missing Markdown target: ${markdown.split("\n")[0]}`, async (t) => {
    const root = fixture(t, { "README.md": `# Test\n\n${markdown}` });
    await assert.rejects(
      checkDocumentation(root, ["README.md"]),
      /README\.md:\d+: link missing\.\w+.*does not exist/,
    );
  });
}

test("scans links in Markdown outside the operator pointer scope", async (t) => {
  const root = fixture(t, {
    "README.md": "# Readme",
    "other/deep/notes.md": "[dead](missing.md)",
  });
  await assert.rejects(
    checkDocumentation(root, ["README.md", "other/deep/notes.md"]),
    /other\/deep\/notes\.md:1: link missing.md does not exist/,
  );
});

test("resolves code pointers from the repository root in every scoped document", async (t) => {
  const files = [
    "OPERATOR.md",
    "README.md",
    "AGENTS.md",
    "plugin/agents/builder.md",
    "plugin/skills/build/deep/notes.md",
  ];
  const root = fixture(t, {
    ...Object.fromEntries(files.map((file) => [file, "`src/main.ts`"])),
    "src/main.ts": "",
  });
  assert.equal((await checkDocumentation(root, files)).pointers, files.length);
  rmSync(path.join(root, "src/main.ts"));
  await assert.rejects(
    checkDocumentation(root, files),
    /plugin\/skills\/build\/deep\/notes\.md:1: pointer src\/main.ts does not exist/,
  );
});

test("handles multiple backticks, space-containing pointers and glob scopes", async (t) => {
  const root = fixture(t, {
    "README.md": "``docs/file with spaces.md`` and `docs/*.md`",
    "docs/file with spaces.md": "",
  });
  assert.equal((await checkDocumentation(root, ["README.md"])).pointers, 2);
  writeFileSync(path.join(root, "README.md"), "`docs/empty/*.md`");
  await assert.rejects(
    checkDocumentation(root, ["README.md"]),
    /matches zero paths/,
  );
});

test("skips non-path code, external paths and parameterized examples", async (t) => {
  const root = fixture(t, {
    "README.md":
      "`agent-pipeline docs agents` `/agent` `~/config.yml` `https://example.invalid` `data.output` `data.verification.readingVerdict` `worktreeSetup.paths` `0.3.11` `plugin/skills/<name>/SKILL.md`",
    "notes.md": "`missing.md`",
  });
  assert.equal(
    (await checkDocumentation(root, ["README.md", "notes.md"])).pointers,
    0,
  );
});

test("exceptions cover only documented runtime artifacts and scoped examples", async (t) => {
  const root = fixture(t, {
    "README.md":
      "`CLAUDE.md` `.agent-pipeline/ledger.jsonl` `.github/CODEOWNERS`",
    "plugin/README.md": "`.github/CODEOWNERS` `pack.md`",
  });
  assert.equal((await checkDocumentation(root, ["README.md"])).exceptions, 3);
  await assert.rejects(
    checkDocumentation(root, ["README.md", "plugin/README.md"]),
    /plugin\/README.md:1: pointer .github\/CODEOWNERS does not exist/,
  );
});

test("optional onboarding reading candidates are exempt only where documented", async (t) => {
  const files = ["OPERATOR.md", "plugin/skills/onboard/SKILL.md"];
  const root = fixture(t, {
    ...Object.fromEntries(
      files.map((file) => [file, "`.github/copilot-instructions.md`"]),
    ),
    "README.md": "`.github/copilot-instructions.md`",
  });
  assert.equal((await checkDocumentation(root, files)).exceptions, 2);
  await assert.rejects(
    checkDocumentation(root, [...files, "README.md"]),
    /README\.md:1: pointer .github\/copilot-instructions\.md does not exist/,
  );
});

test("API-field exclusions do not hide similarly named missing files", async (t) => {
  const root = fixture(t, {
    "README.md":
      "`data.json` `.agent-pipeline/missing.json` `data.verification.readingVerdict.md`",
  });
  await assert.rejects(
    checkDocumentation(root, ["README.md"]),
    /pointer data.json does not exist/,
  );
  writeFileSync(path.join(root, "data.json"), "{}");
  await assert.rejects(
    checkDocumentation(root, ["README.md"]),
    /pointer .agent-pipeline\/missing.json does not exist/,
  );
  mkdirSync(path.join(root, ".agent-pipeline"));
  writeFileSync(path.join(root, ".agent-pipeline/missing.json"), "{}");
  await assert.rejects(
    checkDocumentation(root, ["README.md"]),
    /pointer data\.verification\.readingVerdict\.md does not exist/,
  );
});

test("repair response metadata is an API field, not a repository pointer", async (t) => {
  const root = fixture(t, { "README.md": "`data.repair`" });
  assert.equal((await checkDocumentation(root, ["README.md"])).pointers, 0);
  writeFileSync(path.join(root, "README.md"), "`data.repair.md`");
  await assert.rejects(
    checkDocumentation(root, ["README.md"]),
    /pointer data\.repair\.md does not exist/,
  );
});

test("status alias configuration and inventory fields are not repository pointers", async (t) => {
  const fields = [
    "lifecycle.statusAliases",
    "data.statusLabels.present",
    "data.statusLabels.missing",
  ];
  const root = fixture(t, {
    "README.md": fields.map((field) => `\`${field}\``).join(" "),
  });
  assert.equal((await checkDocumentation(root, ["README.md"])).pointers, 0);
  for (const field of fields) {
    writeFileSync(path.join(root, "README.md"), `\`${field}.md\``);
    await assert.rejects(
      checkDocumentation(root, ["README.md"]),
      /does not exist/,
    );
  }
});

test("governed roots configuration is a field, not a repository pointer", async (t) => {
  const root = fixture(t, { "README.md": "`reviews.governedRoots`" });
  assert.equal((await checkDocumentation(root, ["README.md"])).pointers, 0);
  writeFileSync(path.join(root, "README.md"), "`reviews.governedRoots.md`");
  await assert.rejects(
    checkDocumentation(root, ["README.md"]),
    /pointer reviews\.governedRoots\.md does not exist/,
  );
  writeFileSync(
    path.join(root, "README.md"),
    "[missing](reviews.governedRoots)",
  );
  await assert.rejects(
    checkDocumentation(root, ["README.md"]),
    /link reviews\.governedRoots does not exist/,
  );
});

test("CI findings metadata is an API field, not a repository pointer", async (t) => {
  const root = fixture(t, { "README.md": "`data.ciFindings`" });
  assert.equal((await checkDocumentation(root, ["README.md"])).pointers, 0);
  writeFileSync(path.join(root, "README.md"), "`data.ciFindings.md`");
  await assert.rejects(
    checkDocumentation(root, ["README.md"]),
    /pointer data\.ciFindings\.md does not exist/,
  );
});

test("fails closed on zero Markdown files and zero pointer scope", async (t) => {
  const root = fixture(t, { "other.md": "# Other" });
  await assert.rejects(checkDocumentation(root, []), /zero .md files/);
  await assert.rejects(checkDocumentation(root, ["other.md"]), /zero files/);
});

test("fails closed on missing source files and malformed encoded links", async (t) => {
  const root = fixture(t, { "README.md": "[bad](%zz.md)" });
  await assert.rejects(
    checkDocumentation(root, ["README.md"]),
    /invalid encoded link %zz.md/,
  );
  writeFileSync(path.join(root, "README.md"), "# Readme");
  await assert.rejects(
    checkDocumentation(root, ["README.md", "deleted.md"]),
    /deleted.md: source does not exist/,
  );
});

test("rejects path traversal and symlinks outside the repository", async (t) => {
  const root = fixture(t, { "README.md": "[escape](../outside.md)" });
  await assert.rejects(
    checkDocumentation(root, ["README.md"]),
    /escapes the repository/,
  );
  symlinkSync(os.tmpdir(), path.join(root, "escape"));
  writeFileSync(path.join(root, "README.md"), "`escape/`");
  await assert.rejects(
    checkDocumentation(root, ["README.md"]),
    /symlink escapes the repository/,
  );
});

test("inventory includes all tracked .md files, not untracked or ignored Markdown", async (t) => {
  const root = fixture(t, {
    ".gitignore": "ignored/\n",
    "README.md": "# Readme",
    "nested/a file.md": "# Nested",
    "untracked.md": "[dead](missing.md)",
    "ignored/file.md": "[dead](missing.md)",
  });
  execFileSync("git", ["init", "--quiet"], { cwd: root });
  execFileSync("git", ["add", "README.md", "nested/a file.md"], { cwd: root });
  assert.deepEqual(trackedMarkdown(root), ["README.md", "nested/a file.md"]);
  assert.equal((await checkDocumentation(root)).files, 2);
  execFileSync("git", ["add", "untracked.md"], { cwd: root });
  await assert.rejects(checkDocumentation(root), /untracked.md:1: link/);
});

test("empty inventory and unreadable Git state cannot pass", async (t) => {
  const root = fixture(t);
  assert.throws(() => trackedMarkdown(root), /Command failed/);
  execFileSync("git", ["init", "--quiet"], { cwd: root });
  await assert.rejects(checkDocumentation(root), /zero .md files/);
});

test("the required CI validation runs documentation tests and checks", () => {
  const root = new URL("../", import.meta.url);
  const { scripts } = JSON.parse(
    readFileSync(new URL("package.json", root), "utf8"),
  );
  assert.equal(scripts.validate, "node scripts/validate.mjs");
  const validation = readFileSync(
    new URL("scripts/validate.mjs", root),
    "utf8",
  );
  assert.match(validation, /"docs:check"/);
  assert.match(validation, /spawnSync\("pnpm", \[step\]/);
  assert.equal(
    scripts["docs:check"],
    "node --test scripts/check-docs.test.mjs && node scripts/check-docs.mjs",
  );
  const workflow = readFileSync(
    new URL(".github/workflows/reusable-plugin-contract-integrity.yml", root),
    "utf8",
  );
  assert.match(workflow, /^\s+pnpm validate\s*$/m);
});

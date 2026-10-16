import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import test from "node:test";

const root = new URL("../../", import.meta.url);

function section(markdown, heading) {
  const parts = markdown.split(new RegExp(`^${heading}\\r?$`, "m"));
  assert.equal(
    parts.length,
    2,
    `OPERATOR.md must contain exactly one ${heading} section`,
  );
  const level = heading.indexOf(" ");
  return parts[1].split(new RegExp(`^#{1,${level}} `, "m"))[0];
}

function assertOperatorInventory(markdown, inventory) {
  const catalog = section(markdown, "## Skills and roles");
  for (const [kind, heading] of [
    ["skills", "### Skills"],
    ["roles", "### Roles"],
  ]) {
    assert.ok(
      inventory[kind].length > 0,
      `plugin must contain at least one ${kind === "skills" ? "skill" : "role"}`,
    );
    const documented = [
      ...section(catalog, heading).matchAll(
        /^\| `([^`]+)` \| [^|\r\n]*\S[^|\r\n]* \|\r?$/gm,
      ),
    ].map((match) => match[1]);
    assert.deepEqual(
      documented.sort(),
      [...inventory[kind]].sort(),
      `OPERATOR.md documented ${kind} must exactly match plugin/${kind === "skills" ? "skills" : "agents"}/`,
    );
  }
}

test("OPERATOR.md lists every shipped skill and role, and no stale names", async () => {
  const [markdown, skills, roles] = await Promise.all([
    readFile(new URL("OPERATOR.md", root), "utf8"),
    readdir(new URL("plugin/skills/", root), { withFileTypes: true }),
    readdir(new URL("plugin/agents/", root), { withFileTypes: true }),
  ]);
  assertOperatorInventory(markdown, {
    skills: skills
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name),
    roles: roles
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name.replace(/\.md$/, "")),
  });
});

const example = { skills: ["example-skill"], roles: ["example-role"] };

function documentInventory(inventory) {
  return [
    "# Operator guide",
    "",
    "## Skills and roles",
    "",
    "### Skills",
    "",
    "| Skill | What it does and who runs it |",
    "| --- | --- |",
    ...inventory.skills.map(
      (name) =>
        `| \`${name}\` | The operator uses this skill to start a task. |`,
    ),
    "",
    "### Roles",
    "",
    "| Role | What it does and who runs it |",
    "| --- | --- |",
    ...inventory.roles.map(
      (name) =>
        `| \`${name}\` | The supervisor starts this role to do a job. |`,
    ),
    "",
    "## Outside the inventory",
    "",
  ].join("\n");
}

for (const kind of ["skills", "roles"]) {
  test(`inventory check rejects undocumented ${kind}, even when named elsewhere`, () => {
    const name = `new-${kind}`;
    const inventory = { ...example, [kind]: [...example[kind], name] };
    const markdown =
      documentInventory(example) +
      `\n| \`${name}\` | This mention is outside the inventory. |\n`;
    assert.throws(
      () => assertOperatorInventory(markdown, inventory),
      new RegExp(`documented ${kind} must exactly match`),
    );
  });

  test(`inventory check rejects stale ${kind}`, () => {
    const markdown = documentInventory({
      ...example,
      [kind]: [...example[kind], `retired-${kind}`],
    });
    assert.throws(
      () => assertOperatorInventory(markdown, example),
      new RegExp(`documented ${kind} must exactly match`),
    );
  });

  test(`inventory check fails closed on zero ${kind}, even with an empty table`, () => {
    const inventory = { ...example, [kind]: [] };
    assert.throws(
      () => assertOperatorInventory(documentInventory(inventory), inventory),
      /plugin must contain at least one/,
    );
  });

  test(`inventory check rejects duplicate ${kind}`, () => {
    const markdown = documentInventory({
      ...example,
      [kind]: [...example[kind], ...example[kind]],
    });
    assert.throws(
      () => assertOperatorInventory(markdown, example),
      new RegExp(`documented ${kind} must exactly match`),
    );
  });
}

for (const heading of ["## Skills and roles", "### Skills", "### Roles"]) {
  test(`inventory check fails closed when ${heading} is missing`, () => {
    const markdown = documentInventory(example).replace(
      heading,
      `${heading} renamed`,
    );
    assert.throws(
      () => assertOperatorInventory(markdown, example),
      /must contain exactly one/,
    );
  });
}

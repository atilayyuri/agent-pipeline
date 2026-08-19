import { writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GitAdapter } from "../src/git.js";
import { NodeProcessRunner } from "../src/process.js";
import { cleanup, workspace } from "./helpers.js";

const directories: string[] = [];
const runner = new NodeProcessRunner();

async function git(cwd: string, args: string[]): Promise<void> {
  const response = await runner.run({ command: "git", args, cwd });
  if (response.exitCode !== 0) throw new Error(response.stderr);
}

afterEach(async () => {
  await Promise.all(directories.splice(0).map(cleanup));
});

describe("Git adapter integration", () => {
  it("inspects a real temporary repository and detects dirty state", async () => {
    const root = await workspace("git");
    directories.push(root);
    await git(root, ["init", "--quiet", "--initial-branch=main"]);
    await git(root, ["config", "user.email", "test@example.invalid"]);
    await git(root, ["config", "user.name", "Test"]);
    await writeFile(path.join(root, "README.md"), "one\n");
    await git(root, ["add", "README.md"]);
    await git(root, ["commit", "--quiet", "-m", "initial"]);
    const adapter = new GitAdapter(runner, root);
    expect(await adapter.branch()).toBe("main");
    expect(await adapter.headSha()).toMatch(/^[0-9a-f]{40}$/);
    expect(await adapter.isClean()).toBe(true);
    await writeFile(path.join(root, "README.md"), "two\n");
    expect(await adapter.isClean()).toBe(false);
    await expect(adapter.assertClean()).rejects.toMatchObject({
      outcome: { code: "DIRTY" },
    });
  });
});

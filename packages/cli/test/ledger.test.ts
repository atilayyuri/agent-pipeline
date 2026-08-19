import { mkdir, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Ledger } from "../src/ledger.js";
import { cleanup, workspace } from "./helpers.js";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map(cleanup));
});

describe("append-only ledger", () => {
  it("appends and validates events", async () => {
    const root = await workspace("ledger");
    directories.push(root);
    const ledger = new Ledger(root);
    await ledger.append({
      type: "operation",
      issue: 2,
      payload: { state: "claimed" },
    });
    expect(await ledger.read()).toMatchObject([
      { version: 1, type: "operation", issue: 2 },
    ]);
  });

  it("refuses to append after malformed history", async () => {
    const root = await workspace("bad-ledger");
    directories.push(root);
    const ledger = new Ledger(root);
    await mkdir(path.dirname(ledger.filePath), { recursive: true });
    await writeFile(ledger.filePath, '{"version":999}\n');
    await expect(
      ledger.append({ type: "operation", payload: {} }),
    ).rejects.toThrow(/failed validation/);
  });

  it("rejects a symlinked ledger", async () => {
    const root = await workspace("linked-ledger");
    directories.push(root);
    const target = path.join(root, "target.jsonl");
    const ledger = new Ledger(root);
    await mkdir(path.dirname(ledger.filePath), { recursive: true });
    await writeFile(target, "");
    await symlink(target, ledger.filePath);
    await expect(ledger.read()).rejects.toThrow(/regular file/);
  });
});

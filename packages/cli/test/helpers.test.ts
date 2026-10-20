import * as fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, workspace } from "./helpers.js";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof fs>();
  return { ...actual, rm: vi.fn(actual.rm) };
});

afterEach(() => {
  vi.mocked(fs.rm).mockReset();
});

describe("fixture cleanup", () => {
  it("uses bounded filesystem retries for transient recursive removal errors", async () => {
    const remove = vi.mocked(fs.rm).mockResolvedValueOnce(undefined);
    await cleanup("test/.work/cleanup-fixture");
    expect(remove).toHaveBeenCalledExactlyOnceWith(
      "test/.work/cleanup-fixture",
      { recursive: true, force: true, maxRetries: 5, retryDelay: 100 },
    );
  });

  it("propagates errors after filesystem retries are exhausted", async () => {
    const error = Object.assign(new Error("Directory not empty"), {
      code: "ENOTEMPTY",
    });
    vi.mocked(fs.rm).mockRejectedValueOnce(error);
    await expect(cleanup("test/.work/cleanup-fixture")).rejects.toBe(error);
  });

  it("removes nested fixtures and tolerates an already removed fixture", async () => {
    const directory = await workspace("cleanup");
    try {
      const nested = path.join(directory, "nested");
      await fs.mkdir(nested);
      await fs.writeFile(path.join(nested, "fixture.txt"), "fixture\n");
      await cleanup(directory);
      await expect(fs.stat(directory)).rejects.toMatchObject({
        code: "ENOENT",
      });
      await cleanup(directory);
    } finally {
      await cleanup(directory);
    }
  });
});

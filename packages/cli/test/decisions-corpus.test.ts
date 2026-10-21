import { mkdir, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { readCorpus, type DecisionRecord } from "../src/decisions.js";
import { cleanup, workspace } from "./helpers.js";

const committedCorpus = fileURLToPath(
  new URL("../../../.decisions/", import.meta.url),
);

async function validateCorpus(directory: string) {
  for (const filename of (await readdir(directory)).sort()) {
    if (filename === "README.md" || !filename.endsWith(".md")) continue;
    expect(filename, `Invalid decision filename: ${filename}`).toMatch(
      /^\d{4}-[a-z0-9][a-z0-9-]*\.md$/,
    );
  }

  const records = await readCorpus(directory, "global");
  expect(records.length, `No decisions found in ${directory}`).toBeGreaterThan(
    0,
  );
  const ids = new Set(records.map((record) => record.id));
  for (const record of records) {
    const filename = path.basename(record.path);
    expect(
      record.status === "superseded",
      `${filename}: status: superseded and supersededBy must appear together`,
    ).toBe(record.supersededBy !== undefined);
    if (record.supersededBy !== undefined) {
      expect(
        ids.has(record.supersededBy),
        `${filename}: supersededBy ${record.supersededBy} is missing from the corpus`,
      ).toBe(true);
    }

    const date = new Date(`${record.date}T00:00:00.000Z`);
    const message = `${filename}: invalid calendar date ${record.date}`;
    expect(Number.isFinite(date.getTime()), message).toBe(true);
    expect(date.toISOString().slice(0, 10), message).toBe(record.date);
  }
  return records;
}

function decision(
  id = "0001",
  overrides: Partial<
    Pick<DecisionRecord, "status" | "date" | "supersededBy">
  > = {},
): string {
  return [
    "---",
    `id: ${id}`,
    "title: Fixture decision",
    `status: ${overrides.status ?? "accepted"}`,
    `date: ${overrides.date ?? "2026-09-02"}`,
    ...(overrides.supersededBy === undefined
      ? []
      : [`supersededBy: ${overrides.supersededBy}`]),
    "---",
    "",
    "# Fixture decision",
    "",
  ].join("\n");
}

async function withCorpus(
  files: Record<string, string>,
  check: (directory: string) => Promise<void>,
) {
  const directory = await workspace("decisions-corpus");
  try {
    const corpus = path.join(directory, ".decisions");
    await mkdir(corpus);
    await Promise.all(
      Object.entries(files).map(([filename, text]) =>
        writeFile(path.join(corpus, filename), text),
      ),
    );
    await check(corpus);
  } finally {
    await cleanup(directory);
  }
}

describe("committed decision corpus", () => {
  it("validates the repository's nonempty global corpus", async () => {
    await validateCorpus(committedCorpus);
  });

  it("accepts valid supersession and leap dates without requiring README links", async () => {
    await withCorpus(
      {
        "README.md": "# Decisions\n",
        "notes.txt": "Not a decision.\n",
        "0001-old.md": decision("0001", {
          status: "superseded",
          supersededBy: "0002",
          date: "2000-02-29",
        }),
        "0002-new.md": decision("0002", { date: "2024-02-29" }),
      },
      async (corpus) => {
        expect(await validateCorpus(corpus)).toHaveLength(2);
      },
    );
  });

  it("rejects an empty scan even when README exists", async () => {
    await withCorpus({ "README.md": "# Decisions\n" }, async (corpus) => {
      await expect(validateCorpus(corpus)).rejects.toThrow(
        "No decisions found",
      );
    });
  });

  it.each(["0014_new-rule.md", "14-new-rule.md", "notes.md"])(
    "rejects and names a misnamed Markdown file: %s",
    async (filename) => {
      await withCorpus(
        { "0001-valid.md": decision(), [filename]: decision("0014") },
        async (corpus) => {
          await expect(validateCorpus(corpus)).rejects.toThrow(
            `Invalid decision filename: ${filename}`,
          );
        },
      );
    },
  );

  it("rejects duplicate ids", async () => {
    await withCorpus(
      { "0001-first.md": decision(), "0001-second.md": decision() },
      async (corpus) => {
        await expect(validateCorpus(corpus)).rejects.toThrow(
          "Duplicate decision id 0001",
        );
      },
    );
  });

  it("rejects a frontmatter id that disagrees with its filename", async () => {
    await withCorpus({ "0002-wrong.md": decision() }, async (corpus) => {
      await expect(validateCorpus(corpus)).rejects.toThrow(
        "Decision id 0001 does not match filename 0002-wrong.md",
      );
    });
  });

  it("rejects malformed frontmatter", async () => {
    await withCorpus(
      {
        "0001-malformed.md": decision().replace(
          "title: Fixture decision",
          "title: [",
        ),
      },
      async (corpus) => {
        await expect(validateCorpus(corpus)).rejects.toThrow(
          "Decision frontmatter is not valid YAML: 0001-malformed.md",
        );
      },
    );
  });

  it("rejects a supersededBy id absent from the corpus", async () => {
    await withCorpus(
      {
        "0001-old.md": decision("0001", {
          status: "superseded",
          supersededBy: "0002",
        }),
      },
      async (corpus) => {
        await expect(validateCorpus(corpus)).rejects.toThrow(
          "0001-old.md: supersededBy 0002 is missing from the corpus",
        );
      },
    );
  });

  it("rejects superseded status without supersededBy", async () => {
    await withCorpus(
      { "0001-old.md": decision("0001", { status: "superseded" }) },
      async (corpus) => {
        await expect(validateCorpus(corpus)).rejects.toThrow(
          "0001-old.md: status: superseded and supersededBy must appear together",
        );
      },
    );
  });

  it.each(["proposed", "accepted", "implemented"] as const)(
    "rejects supersededBy with status %s",
    async (status) => {
      await withCorpus(
        {
          "0001-old.md": decision("0001", { status, supersededBy: "0002" }),
          "0002-new.md": decision("0002"),
        },
        async (corpus) => {
          await expect(validateCorpus(corpus)).rejects.toThrow(
            "0001-old.md: status: superseded and supersededBy must appear together",
          );
        },
      );
    },
  );

  it.each([
    "2026-02-29",
    "2026-02-30",
    "1900-02-29",
    "2026-04-31",
    "2026-00-01",
    "2026-13-01",
    "2026-01-00",
    "2026-01-32",
  ])("rejects an impossible calendar date: %s", async (date) => {
    await withCorpus(
      { "0001-invalid-date.md": decision("0001", { date }) },
      async (corpus) => {
        await expect(validateCorpus(corpus)).rejects.toThrow(
          `0001-invalid-date.md: invalid calendar date ${date}`,
        );
      },
    );
  });
});

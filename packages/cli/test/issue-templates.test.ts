import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

type IssueForm = {
  body: Array<{
    id?: string;
    attributes?: { description?: string; placeholder?: string };
  }>;
};

const root = path.resolve("../..");

describe("issue templates", () => {
  it.each([
    ".github/ISSUE_TEMPLATE/change.yml",
    ".github/ISSUE_TEMPLATE/epic.yml",
    "templates/github/ISSUE_TEMPLATE/bug.yml",
    "templates/github/ISSUE_TEMPLATE/change.yml",
    "templates/github/ISSUE_TEMPLATE/epic.yml",
  ])(
    "asks for (CI) or (manual) on each acceptance criterion in %s",
    async (file) => {
      const form = parse(
        await readFile(path.join(root, file), "utf8"),
      ) as IssueForm;
      const acceptance = form.body.find((field) => field.id === "acceptance");
      expect(acceptance?.attributes?.description).toContain(
        "Mark each criterion (CI) when an automated check proves it, or (manual) when a person must check it.",
      );
      const criteria =
        acceptance?.attributes?.placeholder?.trim().split("\n") ?? [];
      expect(criteria.length).toBeGreaterThan(0);
      for (const criterion of criteria) {
        expect(criterion).toMatch(/^- \[ \] \((?:CI|manual)\) \S/);
      }
    },
  );
});

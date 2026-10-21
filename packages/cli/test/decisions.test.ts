import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { executeCommand, type CommandEnvironment } from "../src/commands.js";
import {
  decisionFilename,
  nextDecisionId,
  parseDecision,
  readCorpus,
  renderDecision,
  resolveCorpusLocations,
  scopeDecision,
  slugify,
  splitFrontmatter,
} from "../src/decisions.js";
import { OutcomeError } from "../src/outcome.js";
import { cleanup, result, RoutingRunner, workspace } from "./helpers.js";

function decision(id: string, overrides: Partial<Record<string, string>> = {}) {
  return renderDecision({
    id,
    title: overrides.title ?? `Decision ${id}`,
    status: "accepted",
    date: "2026-09-02",
    tags: ["governance"],
    decides: "something",
    context: "why",
    decision: "what",
    consequences: "cost",
  });
}

describe("decision corpus", () => {
  it("round-trips a rendered decision through the parser", () => {
    const text = decision("0007", { title: "Rule and record" });
    const filename = decisionFilename("0007", "Rule and record");
    expect(filename).toBe("0007-rule-and-record.md");
    const record = parseDecision(text, `/corpus/${filename}`, "global");
    expect(record.id).toBe("0007");
    expect(record.title).toBe("Rule and record");
    expect(record.status).toBe("accepted");
    expect(record.tags).toEqual(["governance"]);
    expect(record.tier).toBe("global");
  });

  it("refuses a record whose id disagrees with its filename", () => {
    expect(() =>
      parseDecision(
        decision("0007"),
        "/corpus/0008-decision-0007.md",
        "global",
      ),
    ).toThrow(OutcomeError);
  });

  it("refuses missing frontmatter and an unknown status", () => {
    expect(() =>
      parseDecision("# no frontmatter\n", "/corpus/0001-x.md", "global"),
    ).toThrow(OutcomeError);
    const bad = decision("0001").replace("status: accepted", "status: maybe");
    expect(() =>
      parseDecision(bad, "/corpus/0001-decision-0001.md", "global"),
    ).toThrow(OutcomeError);
  });

  it("splits frontmatter without swallowing the body", () => {
    const { frontmatter, body } = splitFrontmatter(decision("0001"));
    expect(frontmatter).toContain("id: 0001");
    expect(body.startsWith("# 0001")).toBe(true);
  });

  it("allocates the next id from the highest present, not the count", async () => {
    const directory = await workspace("corpus-next");
    try {
      const corpus = path.join(directory, ".decisions");
      await mkdir(corpus, { recursive: true });
      await writeFile(path.join(corpus, "0001-a.md"), decision("0001"));
      await writeFile(path.join(corpus, "0009-b.md"), decision("0009"));
      const records = await readCorpus(corpus, "global");
      expect(records).toHaveLength(2);
      expect(nextDecisionId(records)).toBe("0010");
    } finally {
      await cleanup(directory);
    }
  });

  it("treats an absent corpus as empty and a duplicate id as a conflict", async () => {
    const directory = await workspace("corpus-edge");
    try {
      expect(await readCorpus(path.join(directory, "nope"), "global")).toEqual(
        [],
      );
      const corpus = path.join(directory, ".decisions");
      await mkdir(corpus, { recursive: true });
      await writeFile(path.join(corpus, "0001-a.md"), decision("0001"));
      await writeFile(path.join(corpus, "0001-b.md"), decision("0001"));
      await expect(readCorpus(corpus, "global")).rejects.toThrow(OutcomeError);
    } finally {
      await cleanup(directory);
    }
  });

  it("ignores files that are not NNNN-slug.md", async () => {
    const directory = await workspace("corpus-ignore");
    try {
      const corpus = path.join(directory, ".decisions");
      await mkdir(corpus, { recursive: true });
      await writeFile(path.join(corpus, "README.md"), "# not a decision\n");
      await writeFile(path.join(corpus, "0001-a.md"), decision("0001"));
      expect(await readCorpus(corpus, "global")).toHaveLength(1);
    } finally {
      await cleanup(directory);
    }
  });

  it("prefers the environment override over a configured or bundled corpus", async () => {
    const locations = await resolveCorpusLocations({
      repoRoot: "/repo",
      userConfig: {
        schemaVersion: 1,
        orchestrator: "someone",
        globalDecisions: "/configured",
        projects: [],
      },
      environment: { AGENT_PIPELINE_DECISIONS: "/override" },
    });
    expect(locations.global).toBe(path.resolve("/override"));
    expect(locations.globalSource).toBe("environment");
    expect(locations.project).toBe(path.join("/repo", ".decisions"));
  });

  it("falls back to the configured corpus, then refuses when nothing is discoverable", async () => {
    const configured = await resolveCorpusLocations({
      userConfig: {
        schemaVersion: 1,
        orchestrator: "someone",
        globalDecisions: "/configured",
        projects: [],
      },
      environment: {},
    });
    expect(configured.globalSource).toBe("user-config");
    expect(configured.project).toBeUndefined();

    // Deliberately under a `node_modules` segment: that is the boundary the
    // walk must not cross, and it is also what makes this assertion independent
    // of whatever corpus happens to sit above the test workspace.
    const installed = await workspace("corpus-none");
    try {
      const nested = path.join(
        installed,
        "node_modules",
        "@scope",
        "cli",
        "dist",
      );
      await mkdir(nested, { recursive: true });
      await mkdir(path.join(installed, ".decisions"), { recursive: true });
      await expect(
        resolveCorpusLocations({ environment: {}, moduleDirectory: nested }),
      ).rejects.toThrow(OutcomeError);
    } finally {
      await cleanup(installed);
    }
  });

  it("never serves a host project's corpus as the global one", async () => {
    const host = await workspace("corpus-host");
    try {
      // The host project has its own decisions. An installed CLI must not adopt
      // them as the law governing the pipeline.
      await mkdir(path.join(host, ".decisions"), { recursive: true });
      const installed = path.join(
        host,
        "node_modules",
        "@scope",
        "cli",
        "dist",
      );
      await mkdir(installed, { recursive: true });
      await expect(
        resolveCorpusLocations({
          repoRoot: host,
          environment: {},
          moduleDirectory: installed,
        }),
      ).rejects.toThrow(OutcomeError);
    } finally {
      await cleanup(host);
    }
  });

  it("discovers a bundled corpus by walking up from the module directory", async () => {
    const directory = await workspace("corpus-bundled");
    try {
      await mkdir(path.join(directory, ".decisions"), { recursive: true });
      const nested = path.join(directory, "packages", "cli", "dist");
      await mkdir(nested, { recursive: true });
      const locations = await resolveCorpusLocations({
        environment: {},
        moduleDirectory: nested,
      });
      expect(locations.globalSource).toBe("bundled");
      expect(locations.global).toBe(path.join(directory, ".decisions"));
    } finally {
      await cleanup(directory);
    }
  });

  it("collapses the two tiers to one inside the pipeline's own repository", async () => {
    // The pipeline repo IS the global corpus home, so its project corpus and
    // global corpus are the same directory. Reporting both would count every
    // decision twice.
    const locations = await resolveCorpusLocations({
      repoRoot: "/pipeline",
      environment: { AGENT_PIPELINE_DECISIONS: "/pipeline/.decisions" },
    });
    expect(locations.global).toBe(path.resolve("/pipeline/.decisions"));
    expect(locations.project).toBeUndefined();
  });

  it("keeps both tiers when the project is not the pipeline", async () => {
    const locations = await resolveCorpusLocations({
      repoRoot: "/some/project",
      environment: { AGENT_PIPELINE_DECISIONS: "/pipeline/.decisions" },
    });
    expect(locations.project).toBe(path.join("/some/project", ".decisions"));
  });

  it("routes by portability rather than by wording", () => {
    expect(scopeDecision(true).tier).toBe("global");
    expect(scopeDecision(false).tier).toBe("project");
  });

  it("slugifies a title and refuses one that yields nothing", () => {
    expect(slugify("Ship it: SHA-bound verdicts, one per gate!")).toBe(
      "ship-it-sha-bound-verdicts-one-per-gate",
    );
    expect(slugify("A".repeat(200)).length).toBeLessThanOrEqual(72);
    expect(() => slugify("...")).toThrow(OutcomeError);
  });
});

describe("decide commands with overlapping tiers", () => {
  let directory: string;
  let globalCorpus: string;
  let projectCorpus: string;
  let environment: CommandEnvironment;

  beforeEach(async () => {
    directory = await workspace("decide-overlap");
    const repo = path.join(
      directory,
      ".git",
      "agent-pipeline",
      "worktrees",
      "issue-206",
    );
    globalCorpus = path.join(directory, "installed", ".decisions");
    projectCorpus = path.join(repo, ".decisions");
    await Promise.all([
      mkdir(globalCorpus, { recursive: true }),
      mkdir(projectCorpus, { recursive: true }),
    ]);
    await Promise.all([
      writeFile(
        path.join(globalCorpus, "0003-global-copy.md"),
        decision("0003"),
      ),
      writeFile(
        path.join(projectCorpus, "0003-project-copy.md"),
        decision("0003"),
      ),
    ]);
    environment = {
      cwd: repo,
      environment: {
        AGENT_PIPELINE_CONFIG_HOME: path.join(directory, "config"),
        AGENT_PIPELINE_DECISIONS: globalCorpus,
      },
      runner: new RoutingRunner((request) =>
        request.command === "git" &&
        request.args?.join(" ") === "rev-parse --show-toplevel"
          ? result(repo)
          : result("", 1, "unexpected command"),
      ),
    };
  });

  afterEach(async () => {
    await cleanup(directory);
  });

  it.each(["copied", "same directory"])(
    "shows ADR 0003 with OK when the project corpus is %s",
    async (corpus) => {
      if (corpus === "same directory") {
        environment.environment = {
          ...environment.environment,
          AGENT_PIPELINE_DECISIONS: projectCorpus,
        };
      }
      const outcome = await executeCommand(
        ["decide", "show", "--id", "0003"],
        environment,
      );
      expect(outcome).toMatchObject({
        ok: true,
        code: "OK",
        data: { id: "0003", tier: "global", text: decision("0003") },
      });
    },
  );

  it("lists identical copies once without hiding unique or conflicting decisions", async () => {
    await Promise.all([
      writeFile(path.join(globalCorpus, "0001-global.md"), decision("0001")),
      writeFile(path.join(projectCorpus, "0002-project.md"), decision("0002")),
      writeFile(path.join(globalCorpus, "0004-global.md"), decision("0004")),
      writeFile(
        path.join(projectCorpus, "0004-project.md"),
        decision("0004").replace("\nwhat\n", "\na different ruling\n"),
      ),
    ]);
    const outcome = await executeCommand(["decide", "list"], environment);
    expect(outcome).toMatchObject({
      ok: true,
      code: "OK",
      data: {
        global: globalCorpus,
        project: projectCorpus,
        count: 5,
        decisions: [
          { id: "0001", tier: "global" },
          { id: "0003", tier: "global" },
          { id: "0004", tier: "global" },
          { id: "0002", tier: "project" },
          { id: "0004", tier: "project" },
        ],
      },
    });
  });

  it.each([
    ["body", "\nwhat\n", "\na different ruling\n"],
    ["title", "title: Decision 0003", "title: Different"],
    ["status", "status: accepted", "status: superseded"],
    ["tags", "tags: [governance]", "tags: [project]"],
  ])("keeps CONFLICT when the %s differs", async (_field, from, to) => {
    await writeFile(
      path.join(projectCorpus, "0003-project-copy.md"),
      decision("0003").replace(from, to),
    );
    await expect(
      executeCommand(["decide", "show", "--id", "0003"], environment),
    ).rejects.toMatchObject({
      outcome: {
        ok: false,
        code: "CONFLICT",
        data: {
          candidates: [
            { id: "0003", tier: "global" },
            { id: "0003", tier: "project" },
          ],
        },
      },
    });
  });

  it.each(["global", "project"])(
    "preserves explicit %s tier reads and id allocation",
    async (tier) => {
      const corpus = tier === "global" ? globalCorpus : projectCorpus;
      const filename = `0003-${tier}-copy.md`;
      expect(
        await executeCommand(["decide", "list", "--tier", tier], environment),
      ).toMatchObject({
        code: "OK",
        data: {
          count: 1,
          decisions: [{ id: "0003", tier, path: path.join(corpus, filename) }],
        },
      });
      expect(
        await executeCommand(
          ["decide", "show", "--id", "0003", "--tier", tier],
          environment,
        ),
      ).toMatchObject({
        code: "OK",
        data: { id: "0003", tier, path: path.join(corpus, filename) },
      });
      expect(
        await executeCommand(["decide", "next", "--tier", tier], environment),
      ).toMatchObject({
        code: "OK",
        data: { id: "0004", highest: "0003", tier, directory: corpus },
      });
    },
  );
});

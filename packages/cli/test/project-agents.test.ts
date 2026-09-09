import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  discoverBundledRoot,
  discoverBundledDirectory,
  readBundledDoc,
  bundledDocs,
} from "../src/bundled.js";
import { OutcomeError } from "../src/outcome.js";
import {
  hasProjectAgentsSection,
  mergeProjectAgents,
  PROJECT_AGENTS_MARKER,
  renderProjectAgents,
} from "../src/project-agents.js";
import { cleanup, testConfig, workspace } from "./helpers.js";

describe("the target repository's AGENTS.md", () => {
  it("points at the contract rather than restating it", () => {
    const text = renderProjectAgents(testConfig());
    // The pointer is a command, never a path: the pipeline lives somewhere
    // machine-local and an absolute path would be wrong elsewhere and would
    // leak an operator detail into a committed file.
    expect(text).toContain("agent-pipeline docs agents");
    expect(text).toContain("agent-pipeline decide list");
    expect(text).not.toMatch(/\/(home|Users)\//);
    expect(text).not.toContain("~/");
  });

  it("states what is genuinely local: commands and namespaces", () => {
    const config = testConfig();
    const text = renderProjectAgents(config);
    expect(text).toContain(config.project.name);
    for (const namespace of config.reviews.namespaces) {
      expect(text).toContain(`\`${namespace.name}\``);
    }
    for (const command of Object.keys(config.commands)) {
      expect(text).toContain(`\`${command}\``);
    }
  });

  it("names the adapter as the authority over itself", () => {
    const text = renderProjectAgents(testConfig());
    expect(text).toContain(".agent-pipeline.yml");
    expect(text).toContain("the adapter wins and this file is stale");
  });

  it("renders a config with no commands without claiming there are some", () => {
    const config = { ...testConfig(), commands: {} };
    const text = renderProjectAgents(config);
    expect(text).toContain("_none declared_");
  });

  it("carries the marker so it can be found again", () => {
    expect(hasProjectAgentsSection(renderProjectAgents(testConfig()))).toBe(
      true,
    );
    expect(hasProjectAgentsSection("# AGENTS.md\n\nour own rules\n")).toBe(
      false,
    );
  });
});

describe("merging into an existing AGENTS.md", () => {
  it("appends and never destroys what was already there", () => {
    const existing = "# AGENTS.md\n\nOur own house rules. Do not lose these.\n";
    const merged = mergeProjectAgents(
      existing,
      renderProjectAgents(testConfig()),
    );
    expect(merged.action).toBe("appended");
    expect(merged.text).toContain("Do not lose these.");
    expect(merged.text).toContain(PROJECT_AGENTS_MARKER);
    // One H1 only: the appended section drops its own title.
    expect(merged.text.match(/^# /gm)).toHaveLength(1);
  });

  it("replaces only a section this tool wrote before", () => {
    const first = mergeProjectAgents(
      "# AGENTS.md\n\nhouse rules\n",
      renderProjectAgents(testConfig()),
    );
    const second = mergeProjectAgents(
      first.text,
      renderProjectAgents({
        ...testConfig(),
        project: { ...testConfig().project, name: "Renamed" },
      }),
    );
    expect(second.action).toBe("replaced");
    expect(second.text).toContain("house rules");
    expect(second.text).toContain("Renamed");
    // Not duplicated: replacing a section leaves one marker, not two.
    expect(second.text.split(PROJECT_AGENTS_MARKER)).toHaveLength(2);
  });
});

describe("finding the pipeline's bundled documents", () => {
  it("walks up to the directory carrying AGENTS.md", async () => {
    const directory = await workspace("bundled-root");
    try {
      await writeFile(
        path.join(directory, bundledDocs.agents),
        "# AGENTS.md\n",
      );
      const nested = path.join(directory, "packages", "cli", "dist");
      await mkdir(nested, { recursive: true });
      expect(await discoverBundledRoot(nested)).toBe(directory);
    } finally {
      await cleanup(directory);
    }
  });

  it("never escapes a node_modules boundary into the host project", async () => {
    const host = await workspace("bundled-host");
    try {
      // The host project has its own AGENTS.md. An installed CLI must not serve
      // it as the pipeline's contract.
      await writeFile(path.join(host, bundledDocs.agents), "# host rules\n");
      const installed = path.join(
        host,
        "node_modules",
        "@scope",
        "cli",
        "dist",
      );
      await mkdir(installed, { recursive: true });
      expect(await discoverBundledRoot(installed)).toBeUndefined();
      await expect(readBundledDoc("agents", installed)).rejects.toThrow(
        OutcomeError,
      );
    } finally {
      await cleanup(host);
    }
  });

  it("reads a document that is really there", async () => {
    const directory = await workspace("bundled-read");
    try {
      await writeFile(
        path.join(directory, bundledDocs.agents),
        "# AGENTS.md\n\nthe contract\n",
      );
      const doc = await readBundledDoc("agents", directory);
      expect(doc.text).toContain("the contract");
      expect(doc.path).toBe(path.join(directory, bundledDocs.agents));
    } finally {
      await cleanup(directory);
    }
  });

  it("exposes the versioned orchestrator contract to runtime agents", async () => {
    const doc = await readBundledDoc("orchestrator", path.resolve("../.."));
    expect(doc.path).toMatch(/plugin\/agents\/orchestrator\.md$/);
    expect(doc.text).toContain("You are the orchestrator");
  });

  it.each(["node_modules/@scope/cli/dist", "vendor/cli/dist"])(
    "reads packaged resources at %s without adopting the host's contract",
    async (relative) => {
      const host = await workspace("packaged-resources");
      try {
        await writeFile(path.join(host, bundledDocs.agents), "# host rules\n");
        const installed = path.join(host, relative);
        const bundle = path.join(installed, "bundle");
        await mkdir(path.join(bundle, ".decisions"), { recursive: true });
        await writeFile(
          path.join(bundle, bundledDocs.agents),
          "# pipeline rules\n",
        );
        expect(await discoverBundledRoot(installed)).toBe(bundle);
        expect(await discoverBundledDirectory(installed, ".decisions")).toBe(
          path.join(bundle, ".decisions"),
        );
        expect((await readBundledDoc("agents", installed)).text).toContain(
          "pipeline rules",
        );
      } finally {
        await cleanup(host);
      }
    },
  );

  it("prefers a refreshed source corpus over the packaged snapshot", async () => {
    const directory = await workspace("refreshed-corpus");
    try {
      const nested = path.join(directory, "packages", "cli", "dist");
      const bundle = path.join(nested, "bundle");
      await mkdir(path.join(bundle, ".decisions"), { recursive: true });
      await mkdir(path.join(directory, ".decisions"));
      await writeFile(path.join(bundle, bundledDocs.agents), "# snapshot\n");
      await writeFile(path.join(directory, bundledDocs.agents), "# source\n");
      expect(await discoverBundledRoot(nested)).toBe(directory);
      expect(await discoverBundledDirectory(nested, ".decisions")).toBe(
        path.join(directory, ".decisions"),
      );
    } finally {
      await cleanup(directory);
    }
  });

  it("refuses a document the root does not carry", async () => {
    const directory = await workspace("bundled-missing");
    try {
      await writeFile(
        path.join(directory, bundledDocs.agents),
        "# AGENTS.md\n",
      );
      await expect(readBundledDoc("roadmap", directory)).rejects.toThrow(
        OutcomeError,
      );
    } finally {
      await cleanup(directory);
    }
  });
});

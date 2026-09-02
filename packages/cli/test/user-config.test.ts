import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { OutcomeError } from "../src/outcome.js";
import {
  createDefaultUserConfig,
  findProject,
  loadUserConfig,
  normalizeHandle,
  parseUserConfigText,
  userConfigPath,
  userConfigToYaml,
} from "../src/user-config.js";
import { cleanup, workspace } from "./helpers.js";

describe("user configuration", () => {
  it("resolves the path from the override, then XDG, then the default", () => {
    expect(userConfigPath({ AGENT_PIPELINE_CONFIG_HOME: "/override" })).toBe(
      path.join("/override", "config.yml"),
    );
    expect(userConfigPath({ XDG_CONFIG_HOME: "/xdg" })).toBe(
      path.join("/xdg", "agent-pipeline", "config.yml"),
    );
    expect(userConfigPath({})).toContain(
      path.join(".config", "agent-pipeline", "config.yml"),
    );
  });

  it("prefers the explicit override over XDG", () => {
    expect(
      userConfigPath({
        AGENT_PIPELINE_CONFIG_HOME: "/override",
        XDG_CONFIG_HOME: "/xdg",
      }),
    ).toBe(path.join("/override", "config.yml"));
  });

  it("round-trips a default configuration", () => {
    const config = createDefaultUserConfig("@atilayyuri");
    expect(config.orchestrator).toBe("atilayyuri");
    const reparsed = parseUserConfigText(userConfigToYaml(config), "test.yml");
    expect(reparsed).toEqual(config);
  });

  it("normalises a leading at-sign", () => {
    expect(normalizeHandle("@someone")).toBe("someone");
    expect(normalizeHandle("someone")).toBe("someone");
  });

  it("rejects unknown keys and a duplicate project", () => {
    expect(() =>
      parseUserConfigText(
        "schemaVersion: 1\norchestrator: someone\nunexpected: true\n",
        "test.yml",
      ),
    ).toThrow(OutcomeError);
    expect(() =>
      parseUserConfigText(
        [
          "schemaVersion: 1",
          "orchestrator: someone",
          "projects:",
          "  - repository: owner/repo",
          "  - repository: owner/repo",
          "",
        ].join("\n"),
        "test.yml",
      ),
    ).toThrow(OutcomeError);
  });

  it("rejects a malformed repository and requires an orchestrator", () => {
    expect(() =>
      parseUserConfigText(
        "schemaVersion: 1\norchestrator: someone\nprojects:\n  - repository: nope\n",
        "test.yml",
      ),
    ).toThrow(OutcomeError);
    expect(() => parseUserConfigText("schemaVersion: 1\n", "test.yml")).toThrow(
      OutcomeError,
    );
  });

  it("reports an absent file as absent, not as a failure", async () => {
    const directory = await workspace("user-config-absent");
    try {
      expect(
        await loadUserConfig({ AGENT_PIPELINE_CONFIG_HOME: directory }),
      ).toBeUndefined();
    } finally {
      await cleanup(directory);
    }
  });

  it("fails on a file that exists and does not parse", async () => {
    const directory = await workspace("user-config-bad");
    try {
      const home = path.join(directory, "home");
      await mkdir(home, { recursive: true });
      await writeFile(path.join(home, "config.yml"), "orchestrator: [\n");
      await expect(
        loadUserConfig({ AGENT_PIPELINE_CONFIG_HOME: home }),
      ).rejects.toThrow(OutcomeError);
    } finally {
      await cleanup(directory);
    }
  });

  it("loads a real file and finds a registered project", async () => {
    const directory = await workspace("user-config-load");
    try {
      const home = path.join(directory, "home");
      await mkdir(home, { recursive: true });
      await writeFile(
        path.join(home, "config.yml"),
        [
          "schemaVersion: 1",
          "orchestrator: atilayyuri",
          "projects:",
          "  - repository: owner/alpha",
          "    initiative: Alpha",
          "  - repository: owner/beta",
          "",
        ].join("\n"),
      );
      const loaded = await loadUserConfig({
        AGENT_PIPELINE_CONFIG_HOME: home,
      });
      expect(loaded).toBeDefined();
      expect(loaded!.config.projects).toHaveLength(2);
      expect(findProject(loaded!.config, "owner/alpha")?.initiative).toBe(
        "Alpha",
      );
      expect(findProject(loaded!.config, "owner/missing")).toBeUndefined();
    } finally {
      await cleanup(directory);
    }
  });
});

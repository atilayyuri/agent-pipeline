import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { copyFile, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { CLI_VERSION } from "../src/cli-info.js";
import { cleanup, workspace } from "./helpers.js";

const binPath = path.resolve("dist", "bin.js");
const packageJson = z
  .object({ version: z.string() })
  .parse(JSON.parse(readFileSync("package.json", "utf8")) as unknown);

function runBin(args: string[], role?: string) {
  return spawnSync(process.execPath, [binPath, ...args], {
    cwd: process.cwd(),
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      LANG: process.env.LANG,
      ...(role === undefined ? {} : { AGENT_PIPELINE_ROLE: role }),
    },
  });
}

describe("built CLI informational flags", () => {
  it("prints global help and exits successfully", () => {
    const result = runBin(["--help"]);
    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("Commands:");
    expect(result.stdout).toContain("review");
    expect(result.stdout).toContain("ship");
  });

  it("prints the package version and exits successfully", () => {
    const result = runBin(["--version"]);
    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout.trim()).toBe(packageJson.version);
    expect(CLI_VERSION).toBe(packageJson.version);
  });

  it("prints command help without repository or GitHub preconditions", () => {
    const result = runBin(["review", "--help"]);
    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("Usage: agent-pipeline review");
    expect(result.stdout).toContain("review prepare");
    expect(result.stdout).toContain("--namespace NAME");
  });

  it("supports short help and version aliases", () => {
    expect(runBin(["-h"]).status).toBe(0);
    expect(runBin(["-v"]).stdout.trim()).toBe(packageJson.version);
    expect(runBin(["-V"]).stdout.trim()).toBe(packageJson.version);
  });

  it("does not turn a malformed command into a successful version probe", () => {
    const result = runBin(["review", "--version"]);
    expect(result.status).toBe(2);
    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: false,
      code: "INVALID_INPUT",
    });
  });

  it("enumerates triage lifecycle states in help for managed triagers", () => {
    const result = runBin(["triage", "apply", "--help"], "triager");
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(
      "triage apply --issue NUMBER --state ready-for-agent|ready-for-human|parked [--dry-run] (from needs-triage)",
    );
    expect(result.stdout).toContain(
      "triage approve --issue NUMBER --state ready-for-agent|parked [--dry-run] (from ready-for-human|parked|claimed|planned|building|review|repair|ci-healing|ready-to-ship; human-only)",
    );
  });

  it("allows managed workers to discover commands without credentials", () => {
    const result = runBin(["verify", "--help"], "builder");
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Usage: agent-pipeline verify");
  });

  it.each([
    ["reviewer", ["build", "open-pr", "--issue", "1"]],
    ["builder", ["review", "post", "--pr", "1"]],
    ["planner", ["plan-epic", "approve", "--issue", "1"]],
    ["builder", ["agent", "run", "--role", "shipper", "--pr", "1"]],
    ["unknown-role", ["board"]],
  ])("refuses %s cross-role commands before dispatch: %j", (role, args) => {
    const result = runBin(args, role);
    expect(result.status).toBe(12);
    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: false,
      code: "UNAUTHORIZED",
      retryable: false,
    });
  });

  it("answers version probes without loading the command graph", async () => {
    const directory = await workspace("version-leaf");
    try {
      await mkdir(path.join(directory, "dist"));
      await copyFile(binPath, path.join(directory, "dist", "bin.js"));
      await copyFile(
        path.resolve("dist", "version.js"),
        path.join(directory, "dist", "version.js"),
      );
      await writeFile(
        path.join(directory, "package.json"),
        JSON.stringify({ type: "module", version: packageJson.version }),
      );
      for (const flag of ["--version", "-v", "-V"]) {
        const result = spawnSync(
          process.execPath,
          [path.join(directory, "dist", "bin.js"), flag],
          { encoding: "utf8" },
        );
        expect(result.status).toBe(0);
        expect(result.stderr).toBe("");
        expect(result.stdout.trim()).toBe(packageJson.version);
      }
    } finally {
      await cleanup(directory);
    }
  });
});

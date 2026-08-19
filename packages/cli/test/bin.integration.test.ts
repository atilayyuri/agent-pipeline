import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { CLI_VERSION } from "../src/cli-info.js";

const binPath = path.resolve("dist", "bin.js");
const packageJson = z
  .object({ version: z.string() })
  .parse(JSON.parse(readFileSync("package.json", "utf8")) as unknown);

function runBin(args: string[]) {
  return spawnSync(process.execPath, [binPath, ...args], {
    cwd: process.cwd(),
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      LANG: process.env.LANG,
    },
  });
}

beforeAll(() => {
  const result = spawnSync(
    process.execPath,
    [
      path.resolve("node_modules", "typescript", "bin", "tsc"),
      "-p",
      "tsconfig.build.json",
    ],
    {
      cwd: process.cwd(),
      encoding: "utf8",
    },
  );
  if (result.status !== 0) {
    throw new Error(result.stderr || result.stdout);
  }
});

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
    expect(result.stdout.trim()).toBe("0.1.1");
    expect(CLI_VERSION).toBe(packageJson.version);
  });

  it("prints command help without repository or GitHub preconditions", () => {
    const result = runBin(["review", "--help"]);
    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("Usage: agent-pipeline review");
    expect(result.stdout).toContain("review scope|post");
  });

  it("supports short help and version aliases", () => {
    expect(runBin(["-h"]).status).toBe(0);
    expect(runBin(["-v"]).stdout.trim()).toBe("0.1.1");
  });
});

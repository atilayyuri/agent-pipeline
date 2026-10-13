import { spawnSync } from "node:child_process";
import path from "node:path";

export default function buildDistributionOnce(): void {
  const result = spawnSync(
    process.execPath,
    [
      path.resolve("node_modules/typescript/bin/tsc"),
      "-p",
      "tsconfig.build.json",
    ],
    { cwd: process.cwd(), encoding: "utf8" },
  );
  if (result.status !== 0) throw new Error(result.stdout || result.stderr);
}

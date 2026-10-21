#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import path from "node:path";

const command = path.basename(process.argv[1]);
const args = process.argv.slice(2);
const assigned = process.env.GH_TOKEN === "compiled-triager-fixture-secret";
appendFileSync(
  path.join(process.env.HOME, "calls.jsonl"),
  `${JSON.stringify({
    command,
    args,
    assigned,
    ambient: process.env.GH_TOKEN === "compiled-human-fixture-secret",
    sibling: process.env.BUILDER_FIXTURE_TOKEN !== undefined,
    model: process.env.ANTHROPIC_API_KEY !== undefined,
  })}\n`,
);
if (command === "git" && args.join(" ") === "remote get-url origin") {
  process.stdout.write("https://github.com/owner/repo.git\n");
} else if (command === "gh" && args.join(" ") === "api user --include") {
  process.stdout.write(
    JSON.stringify({ login: assigned ? "triager" : "human" }),
  );
} else {
  process.stderr.write("Fixture dependency boundary reached\n");
  process.exitCode = 1;
}

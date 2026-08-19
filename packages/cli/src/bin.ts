#!/usr/bin/env node
import { executeCommand } from "./commands.js";
import { CLI_VERSION, renderHelp } from "./cli-info.js";
import { failureFromUnknown, processExitCode } from "./outcome.js";
import { NodeProcessRunner } from "./process.js";

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes("--version") || args.includes("-v")) {
    process.stdout.write(`${CLI_VERSION}\n`);
    return;
  }
  if (args.length === 0 || args.includes("--help") || args.includes("-h")) {
    const command = args.find((argument) => !argument.startsWith("-"));
    process.stdout.write(`${renderHelp(command)}\n`);
    return;
  }
  let outcome;
  try {
    outcome = await executeCommand(args, {
      cwd: process.cwd(),
      runner: new NodeProcessRunner(),
    });
  } catch (error) {
    outcome = failureFromUnknown(error);
    process.stderr.write(`${outcome.code}: ${outcome.message}\n`);
  }
  process.stdout.write(`${JSON.stringify(outcome)}\n`);
  process.exitCode = processExitCode(outcome);
}

await main();

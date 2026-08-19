#!/usr/bin/env node
import { executeCommand } from "./commands.js";
import { failureFromUnknown, processExitCode } from "./outcome.js";
import { NodeProcessRunner } from "./process.js";

async function main(): Promise<void> {
  let outcome;
  try {
    outcome = await executeCommand(process.argv.slice(2), {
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

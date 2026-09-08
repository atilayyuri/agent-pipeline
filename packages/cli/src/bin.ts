#!/usr/bin/env node
import { CLI_VERSION } from "./version.js";

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.length === 1 && ["--version", "-v", "-V"].includes(args[0]!)) {
    process.stdout.write(`${CLI_VERSION}\n`);
    return;
  }
  if (args.length === 0 || args.includes("--help") || args.includes("-h")) {
    const { renderHelp } = await import("./cli-info.js");
    const command = args.find((argument) => !argument.startsWith("-"));
    process.stdout.write(`${renderHelp(command)}\n`);
    return;
  }
  const { failureFromUnknown, processExitCode } = await import("./outcome.js");
  const controller = new AbortController();
  const abort = (): void => controller.abort();
  process.on("SIGINT", abort);
  process.on("SIGTERM", abort);
  let outcome;
  try {
    const { dispatchCommand } = await import("./dispatch.js");
    const { NodeProcessRunner } = await import("./process.js");
    outcome = await dispatchCommand(args, {
      cwd: process.cwd(),
      runner: new NodeProcessRunner(),
      signal: controller.signal,
      ...(process.argv[1] === undefined ? {} : { cliPath: process.argv[1] }),
    });
  } catch (error) {
    outcome = failureFromUnknown(error);
    process.stderr.write(`${outcome.code}: ${outcome.message}\n`);
  } finally {
    process.off("SIGINT", abort);
    process.off("SIGTERM", abort);
  }
  process.stdout.write(`${JSON.stringify(outcome)}\n`);
  process.exitCode = processExitCode(outcome);
}

await main();

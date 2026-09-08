import { dispatchCommand } from "../../dist/dispatch.js";
import { failureFromUnknown, processExitCode } from "../../dist/outcome.js";
import { NodeProcessRunner } from "../../dist/process.js";

let outcome;
try {
  outcome = await dispatchCommand(process.argv.slice(2), {
    cwd: process.cwd(),
    runner: new NodeProcessRunner(),
    environment: process.env,
  });
} catch (error) {
  outcome = failureFromUnknown(error);
}
process.stdout.write(`${JSON.stringify(outcome)}\n`);
process.exitCode = processExitCode(outcome);

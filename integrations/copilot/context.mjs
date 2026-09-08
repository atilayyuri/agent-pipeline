import { spawnSync } from "node:child_process";

const [runtime, executable, ...executableArgs] = process.argv.slice(2);
let context = "";
if (process.env.AGENT_PIPELINE_ROLE === undefined && executable) {
  const result = spawnSync(
    executable,
    [...executableArgs, "operate", "next-state"],
    {
      cwd: process.cwd(),
      encoding: "utf8",
      timeout: 2_500,
      maxBuffer: 128 * 1024,
      shell: false,
      stdio: ["ignore", "pipe", "ignore"],
    },
  );
  try {
    const outcome = JSON.parse(result.stdout ?? "");
    if (
      result.status === 0 &&
      outcome.ok &&
      Array.isArray(outcome.data?.lanes)
    ) {
      const lanes = outcome.data.lanes;
      const rows = lanes.slice(0, 12).map((lane) => ({
        target: lane.target,
        next: lane.next,
        stop: lane.stop,
      }));
      context = `agent-pipeline: ${lanes.length} repository lanes. ${JSON.stringify(rows)}\nUse agent-pipeline operate next-state --issue <number> for current gates.`;
    }
  } catch {
    // Context is optional; never turn an unreadable dashboard into an empty board.
  }
  if (!context) {
    context =
      "agent-pipeline: repository state is unavailable. Run agent-pipeline operate next-state to inspect it. No empty-state assumption is safe.";
  }
}
const output =
  context === ""
    ? {}
    : runtime === "claude"
      ? {
          hookSpecificOutput: {
            hookEventName: "SessionStart",
            additionalContext: context,
          },
        }
      : { additionalContext: context };
process.stdout.write(`${JSON.stringify(output)}\n`);

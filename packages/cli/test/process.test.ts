import { describe, expect, it } from "vitest";
import { NodeProcessRunner } from "../src/process.js";

describe("process runner", () => {
  it("executes argv without an implicit shell", async () => {
    const runner = new NodeProcessRunner();
    const response = await runner.run({
      command: process.execPath,
      args: ["-e", "process.stdout.write(process.argv[1])", "a; echo injected"],
    });
    expect(response).toMatchObject({
      exitCode: 0,
      stdout: "a; echo injected",
      timedOut: false,
    });
  });

  it("terminates commands that exceed their timeout", async () => {
    const runner = new NodeProcessRunner();
    const response = await runner.run({
      command: process.execPath,
      args: ["-e", "setTimeout(() => {}, 10000)"],
      timeoutMs: 25,
    });
    expect(response.timedOut).toBe(true);
    expect(response.exitCode).not.toBe(0);
  });

  it("does not inherit secrets outside the explicit environment allowlist", async () => {
    const runner = new NodeProcessRunner();
    const previous = process.env.AGENT_PIPELINE_TEST_SECRET;
    process.env.AGENT_PIPELINE_TEST_SECRET = "should-not-leak";
    try {
      const response = await runner.run({
        command: process.execPath,
        args: [
          "-e",
          "process.stdout.write(process.env.AGENT_PIPELINE_TEST_SECRET ?? 'absent')",
        ],
        inheritEnv: ["PATH"],
      });
      expect(response.stdout).toBe("absent");
    } finally {
      if (previous === undefined) delete process.env.AGENT_PIPELINE_TEST_SECRET;
      else process.env.AGENT_PIPELINE_TEST_SECRET = previous;
    }
  });
});

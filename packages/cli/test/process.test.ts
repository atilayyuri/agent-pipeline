import { readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { NodeProcessRunner } from "../src/process.js";
import { cleanup, workspace } from "./helpers.js";

async function isRunning(pid: number): Promise<boolean> {
  try {
    process.kill(pid, 0);
    if (process.platform === "linux") {
      const stat = await readFile(`/proc/${pid}/stat`, "utf8");
      return !/\) Z /.test(stat);
    }
    return true;
  } catch (error) {
    if (
      ["ESRCH", "ENOENT"].includes((error as NodeJS.ErrnoException).code ?? "")
    )
      return false;
    throw error;
  }
}

async function killFixturePids(file: string): Promise<void> {
  let pids: number[];
  try {
    pids = JSON.parse(await readFile(file, "utf8")) as number[];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  for (const pid of pids) {
    if (await isRunning(pid)) process.kill(pid, "SIGKILL");
  }
}

describe("process runner", () => {
  it.each(["timeout", "exited", "abort", "overflow"] as const)(
    "kills descendants holding inherited pipes after %s",
    async (completion) => {
      const directory = await workspace("process-tree");
      const pidFile = path.join(directory, "pids.json");
      const script = path.join(directory, "parent.cjs");
      await writeFile(
        script,
        [
          "const { spawn } = require('node:child_process');",
          "const { writeFileSync } = require('node:fs');",
          `const child = spawn(process.execPath, ['-e', ${JSON.stringify(
            "process.on('SIGTERM', () => {}); process.send('ready'); setInterval(() => {}, 1000);",
          )}], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });`,
          "child.on('message', () => {",
          `  writeFileSync(process.argv[2], JSON.stringify([process.pid, child.pid]));`,
          completion === "exited"
            ? "  process.exit(0);"
            : completion === "overflow"
              ? "  setInterval(() => process.stdout.write('x'.repeat(4096)), 1);"
              : "  setInterval(() => {}, 1000);",
          "});",
        ].join("\n"),
      );
      let guard: NodeJS.Timeout | undefined;
      const controller = new AbortController();
      try {
        const running = Promise.race([
          new NodeProcessRunner().run({
            command: process.execPath,
            args: [script, pidFile],
            ...(completion === "timeout" ? { timeoutMs: 2_000 } : {}),
            ...(completion === "overflow" ? { maxOutputBytes: 1_024 } : {}),
            signal: controller.signal,
          }),
          new Promise<never>((_, reject) => {
            guard = setTimeout(
              () => reject(new Error("Process tree kept inherited pipes open")),
              6_000,
            );
          }),
        ]);
        if (completion === "abort") {
          await expect.poll(async () => readFile(pidFile, "utf8")).toBeTruthy();
          controller.abort();
        }
        if (completion === "abort" || completion === "overflow") {
          await expect(running).rejects.toThrow(
            completion === "abort" ? "cancelled" : "output exceeded limit",
          );
        } else {
          const response = await running;
          expect(response.timedOut).toBe(completion === "timeout");
          if (completion === "exited") expect(response.exitCode).toBe(0);
        }
        const pids = JSON.parse(await readFile(pidFile, "utf8")) as number[];
        await expect
          .poll(async () => Promise.all(pids.map(isRunning)))
          .toEqual([false, false]);
      } finally {
        if (guard !== undefined) clearTimeout(guard);
        controller.abort();
        await killFixturePids(pidFile);
        await cleanup(directory);
      }
    },
    10_000,
  );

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

  it.each(["stdout", "stderr", "combined"] as const)(
    "reports the output limit and observed bytes for %s overflow",
    async (stream) => {
      await expect(
        new NodeProcessRunner().run({
          command: process.execPath,
          args: [
            "-e",
            `const {writeSync} = require('node:fs');
${
  stream === "combined"
    ? "writeSync(1, Buffer.alloc(1024)); writeSync(2, Buffer.alloc(1024));"
    : `writeSync(${stream === "stdout" ? 1 : 2}, Buffer.alloc(2048));`
}`,
          ],
          maxOutputBytes: 1024,
        }),
      ).rejects.toMatchObject({
        outcome: {
          code: "OUTPUT_LIMIT",
          message: "Process output exceeded limit",
          data: { maxOutputBytes: 1024, outputBytes: 2048 },
        },
      });
    },
  );

  it("accepts output exactly at the configured limit", async () => {
    const response = await new NodeProcessRunner().run({
      command: process.execPath,
      args: ["-e", "process.stdout.write('x'.repeat(1024))"],
      maxOutputBytes: 1024,
    });
    expect(response.exitCode).toBe(0);
    expect(response.stdout).toHaveLength(1024);
  });

  it("rejects ambiguous file-backed output limits before spawning", async () => {
    const onSpawn = vi.fn();
    await expect(
      new NodeProcessRunner().run({
        command: process.execPath,
        maxOutputBytes: 1024,
        outputFiles: { stdout: "unused-stdout", stderr: "unused-stderr" },
        onSpawn,
      }),
    ).rejects.toMatchObject({ outcome: { code: "INVALID_INPUT" } });
    expect(onSpawn).not.toHaveBeenCalled();
  });

  it("redacts secrets across streamed chunk boundaries without corrupting UTF-8", async () => {
    const directory = await workspace("process-file-output");
    const stdout = path.join(directory, "stdout");
    const stderr = path.join(directory, "stderr");
    try {
      const response = await new NodeProcessRunner().run({
        command: process.execPath,
        args: [
          "-e",
          `const {writeSync} = require('node:fs');
writeSync(1, 'prefix private-');
writeSync(2, 'before private-');
setTimeout(() => {
  writeSync(1, 'secret ');
  writeSync(1, Buffer.from([0xe2]));
  setTimeout(() => writeSync(1, Buffer.from([0x82, 0xac])), 20);
  writeSync(2, 'secret after');
}, 20);`,
        ],
        outputFiles: { stdout, stderr, redactions: ["private-secret"] },
      });
      expect(response).toMatchObject({
        exitCode: 0,
        stdout: "prefix [REDACTED] €",
        stderr: "before [REDACTED] after",
      });
      expect(await readFile(stdout, "utf8")).toBe(response.stdout);
      expect(await readFile(stderr, "utf8")).toBe(response.stderr);
      for (const file of [stdout, stderr]) {
        expect((await stat(file)).mode & 0o777).toBe(0o600);
      }
    } finally {
      await cleanup(directory);
    }
  });

  it("refuses to overwrite an existing output file before spawning", async () => {
    const directory = await workspace("process-existing-output");
    const stdout = path.join(directory, "stdout");
    const onSpawn = vi.fn();
    try {
      await writeFile(stdout, "keep this");
      await expect(
        new NodeProcessRunner().run({
          command: process.execPath,
          outputFiles: { stdout, stderr: path.join(directory, "stderr") },
          onSpawn,
        }),
      ).rejects.toMatchObject({ code: "EEXIST" });
      expect(onSpawn).not.toHaveBeenCalled();
      expect(await readFile(stdout, "utf8")).toBe("keep this");
    } finally {
      await cleanup(directory);
    }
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

  it("reports the final signal when a timed-out process ignores SIGTERM", async () => {
    const response = await new NodeProcessRunner().run({
      command: process.execPath,
      args: [
        "-e",
        "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)",
      ],
      timeoutMs: 500,
    });
    expect(response).toMatchObject({
      timedOut: true,
      signal: "SIGKILL",
    });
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

  it("keeps explicit concurrent role environments separate", async () => {
    const runner = new NodeProcessRunner();
    const before = process.env.GH_TOKEN;
    const responses = await Promise.all(
      ["builder", "reviewer"].map((role) =>
        runner.run({
          command: process.execPath,
          args: [
            "-e",
            "setTimeout(() => process.stdout.write(process.env.GH_TOKEN === process.argv[1] ? 'assigned' : 'wrong'), 20)",
            `dummy-${role}`,
          ],
          env: { GH_TOKEN: `dummy-${role}` },
          inheritEnv: ["GH_TOKEN"],
        }),
      ),
    );
    expect(responses.map((response) => response.stdout)).toEqual([
      "assigned",
      "assigned",
    ]);
    expect(process.env.GH_TOKEN === before).toBe(true);
  });

  it("does not start an already cancelled request", async () => {
    const controller = new AbortController();
    controller.abort("do not include arbitrary abort reasons in diagnostics");
    await expect(
      new NodeProcessRunner().run({
        command: "nonexistent-process",
        signal: controller.signal,
      }),
    ).rejects.toThrow("Process was cancelled");
  });

  it("reports the managed process-group leader synchronously before stdin delivery", async () => {
    let spawnedPid: number | undefined;
    const running = new NodeProcessRunner().run({
      command: process.execPath,
      args: [
        "-e",
        "process.stdin.resume(); process.stdin.on('end', () => process.stdout.write(String(process.pid)));",
      ],
      input: "go",
      onSpawn(pid) {
        spawnedPid = pid;
      },
    });
    try {
      expect(spawnedPid).toBeGreaterThan(0);
      expect((await running).stdout).toBe(String(spawnedPid));
    } finally {
      await running;
    }
  });

  it("terminates the group if recording the spawned PID fails", async () => {
    let spawnedPid: number | undefined;
    await expect(
      new NodeProcessRunner().run({
        command: process.execPath,
        args: ["-e", "setInterval(() => {}, 1000)"],
        timeoutMs: 1_000,
        onSpawn(pid) {
          spawnedPid = pid;
          throw new Error("Could not persist fixture process identity");
        },
      }),
    ).rejects.toThrow("Could not persist fixture process identity");
    expect(spawnedPid).toBeGreaterThan(0);
    await expect.poll(() => isRunning(spawnedPid!)).toBe(false);
  });

  it("handles a child that exits without reading a large stdin", async () => {
    const response = await new NodeProcessRunner().run({
      command: process.execPath,
      args: ["-e", "process.exit(0)"],
      input: "x".repeat(8 * 1024 * 1024),
    });
    expect(response.exitCode).toBe(0);
  });

  it("preserves multibyte output across chunks", async () => {
    const response = await new NodeProcessRunner().run({
      command: process.execPath,
      args: [
        "-e",
        "process.stdout.write(Buffer.from([0xe2])); setTimeout(() => process.stdout.write(Buffer.from([0x82, 0xac])), 20)",
      ],
    });
    expect(response.stdout).toBe("€");
  });

  it("cleans timeouts and cancellation listeners after completion", async () => {
    const timeoutMs = 54_321;
    const controller = new AbortController();
    const setTimer = vi.spyOn(globalThis, "setTimeout");
    const clearTimer = vi.spyOn(globalThis, "clearTimeout");
    const removeListener = vi.spyOn(controller.signal, "removeEventListener");
    try {
      const response = await new NodeProcessRunner().run({
        command: process.execPath,
        args: ["-e", "process.stdout.write('finished')"],
        timeoutMs,
        signal: controller.signal,
      });
      controller.abort();
      expect(response).toMatchObject({
        exitCode: 0,
        stdout: "finished",
        timedOut: false,
      });
      const call = setTimer.mock.calls.findIndex(([, ms]) => ms === timeoutMs);
      expect(call).toBeGreaterThanOrEqual(0);
      expect(clearTimer).toHaveBeenCalledWith(
        setTimer.mock.results[call]?.value,
      );
      expect(removeListener).toHaveBeenCalledWith(
        "abort",
        expect.any(Function),
      );
    } finally {
      setTimer.mockRestore();
      clearTimer.mockRestore();
      removeListener.mockRestore();
    }
  });

  it("reports spawn failure without waiting for a timeout", async () => {
    let reportedPid: number | undefined;
    await expect(
      new NodeProcessRunner().run({
        command: "agent-pipeline-nonexistent-process-fixture",
        timeoutMs: 10_000,
        onSpawn(pid) {
          reportedPid = pid;
        },
      }),
    ).rejects.toThrow("ENOENT");
    expect(reportedPid).toBeUndefined();
  });
});

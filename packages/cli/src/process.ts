import { spawn } from "node:child_process";
import { writeSync } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { OutcomeError } from "./outcome.js";

export interface ProcessRequest {
  command: string;
  args?: readonly string[];
  cwd?: string;
  env?: Readonly<Record<string, string | undefined>>;
  inheritEnv?: readonly string[];
  /** Explicit opt-in for deterministic GitHub API or Git transport authentication. */
  githubAuth?: boolean;
  githubRepository?: string;
  input?: string;
  timeoutMs?: number;
  maxOutputBytes?: number;
  /** Redirect unlimited output to private files; return only the last 64 KiB per stream. */
  outputFiles?: {
    stdout: string;
    stderr: string;
    redactions?: readonly string[];
  };
  signal?: AbortSignal;
  /** Called synchronously with the process-group leader PID before stdin delivery. */
  onSpawn?: (pid: number) => void;
}

export interface ProcessResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
}

export interface ProcessRunner {
  run(request: ProcessRequest): Promise<ProcessResult>;
}

async function outputTail(file: FileHandle): Promise<string> {
  const { size } = await file.stat();
  const buffer = Buffer.alloc(Math.min(size, 64 * 1024));
  let offset = 0;
  while (offset < buffer.length) {
    const { bytesRead } = await file.read(
      buffer,
      offset,
      buffer.length - offset,
      size - buffer.length + offset,
    );
    if (bytesRead === 0) break;
    offset += bytesRead;
  }
  return buffer.subarray(0, offset).toString("utf8");
}

function outputSink(file: FileHandle, redactions: readonly string[]) {
  const tokens = redactions
    .filter((token) => token.length > 0)
    .map((token) => Buffer.from(token));
  // Retain a suffix so credentials split across chunks are never written.
  const overlap = Math.max(1, ...tokens.map((token) => token.length)) - 1;
  let pending = Buffer.alloc(0);
  const write = (buffer: Buffer): void => {
    let offset = 0;
    while (offset < buffer.length) {
      const written = writeSync(file.fd, buffer, offset);
      if (written === 0) throw new Error("Output file write made no progress");
      offset += written;
    }
  };
  const append = (chunk: Buffer, flush = false): void => {
    pending = Buffer.concat([pending, chunk]);
    const end = flush ? pending.length : Math.max(0, pending.length - overlap);
    let offset = 0;
    while (offset < end) {
      let match = -1;
      let length = 0;
      for (const token of tokens) {
        const index = pending.indexOf(token, offset);
        if (index >= 0 && (match === -1 || index < match)) {
          match = index;
          length = token.length;
        }
      }
      if (match === -1 || match >= end) break;
      write(pending.subarray(offset, match));
      write(Buffer.from("[REDACTED]"));
      offset = match + length;
    }
    write(pending.subarray(offset, Math.max(offset, end)));
    pending = pending.subarray(Math.max(offset, end));
  };
  return { append, finish: () => append(Buffer.alloc(0), true) };
}

export class NodeProcessRunner implements ProcessRunner {
  async run(request: ProcessRequest): Promise<ProcessResult> {
    if (process.platform === "win32") {
      throw new OutcomeError(
        "COMMAND_FAILED",
        "Native Windows process supervision is unsupported; use WSL",
      );
    }
    if (request.signal?.aborted) {
      throw new OutcomeError("COMMAND_FAILED", "Process was cancelled", {
        reason: "CANCELLED",
      });
    }
    const maxOutputBytes = request.maxOutputBytes ?? 4 * 1024 * 1024;
    if (!Number.isSafeInteger(maxOutputBytes) || maxOutputBytes < 0) {
      throw new OutcomeError("INVALID_INPUT", "Invalid process output limit");
    }
    if (
      request.outputFiles !== undefined &&
      request.maxOutputBytes !== undefined
    ) {
      throw new OutcomeError(
        "INVALID_INPUT",
        "File-backed process output cannot also have an output limit",
      );
    }
    if (
      request.timeoutMs !== undefined &&
      (!Number.isSafeInteger(request.timeoutMs) ||
        request.timeoutMs < 0 ||
        request.timeoutMs > 2_147_483_647)
    ) {
      throw new OutcomeError("INVALID_INPUT", "Invalid process timeout");
    }
    const stdoutFile =
      request.outputFiles === undefined
        ? undefined
        : await open(request.outputFiles.stdout, "wx+", 0o600);
    let stderrFile: FileHandle | undefined;
    try {
      if (request.outputFiles !== undefined) {
        stderrFile = await open(request.outputFiles.stderr, "wx+", 0o600);
      }
      const redactions = request.outputFiles?.redactions ?? [];
      const stdoutSink =
        stdoutFile === undefined
          ? undefined
          : outputSink(stdoutFile, redactions);
      const stderrSink =
        stderrFile === undefined
          ? undefined
          : outputSink(stderrFile, redactions);
      const result = await new Promise<ProcessResult>((resolve, reject) => {
        const child = spawn(request.command, [...(request.args ?? [])], {
          cwd: request.cwd,
          env: {
            ...Object.fromEntries(
              (request.inheritEnv ?? [])
                .map((name) => [name, process.env[name]])
                .filter(
                  (entry): entry is [string, string] => entry[1] !== undefined,
                ),
            ),
            ...request.env,
          },
          shell: false,
          stdio: "pipe",
          // A separate POSIX process group stays referenced and supervised here.
          detached: true,
        });
        const stdout: Buffer[] = [];
        const stderr: Buffer[] = [];
        let totalBytes = 0;
        let timedOut = false;
        let settled = false;
        let stopping = false;
        let closed = false;
        let leaderExited = false;
        let groupGone = false;
        let exitCode: number | null = null;
        let exitSignal: NodeJS.Signals | null = null;
        let failure: Error | undefined;
        let outputFailed = false;
        let killTimeout: NodeJS.Timeout | undefined;
        let timeout: NodeJS.Timeout | undefined;

        const signalGroup = (signal: NodeJS.Signals | 0): boolean => {
          if (child.pid === undefined || groupGone) return false;
          try {
            process.kill(-child.pid, signal);
            return true;
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ESRCH") {
              groupGone = true;
              return false;
            }
            failure ??= new OutcomeError(
              "COMMAND_FAILED",
              "Could not signal the supervised process group",
              { code: (error as NodeJS.ErrnoException).code },
            );
            return true;
          }
        };

        const finish = (): void => {
          if (settled) return;
          settled = true;
          if (timeout !== undefined) clearTimeout(timeout);
          if (killTimeout !== undefined) clearTimeout(killTimeout);
          request.signal?.removeEventListener("abort", abort);
          child.stdin.destroy();
          child.stdout.destroy();
          child.stderr.destroy();
          if (!outputFailed) {
            try {
              stdoutSink?.finish();
              stderrSink?.finish();
            } catch (error) {
              failure ??= new OutcomeError(
                "COMMAND_FAILED",
                "Process output could not be retained",
                {
                  message:
                    error instanceof Error
                      ? error.message
                      : "Output write failed",
                },
              );
            }
          }
          if (failure !== undefined) {
            reject(failure);
          } else {
            resolve({
              exitCode: exitCode ?? 1,
              stdout: Buffer.concat(stdout).toString("utf8"),
              stderr: Buffer.concat(stderr).toString("utf8"),
              signal: exitSignal,
              timedOut,
            });
          }
        };

        const stop = (): void => {
          if (settled || stopping) return;
          stopping = true;
          if (timeout !== undefined) clearTimeout(timeout);
          child.stdin.destroy();
          signalGroup("SIGTERM");
          // A leader can exit before its descendants or their inherited pipes.
          // Keep escalation alive until the entire supervised group is gone.
          killTimeout = setTimeout(() => {
            if (signalGroup("SIGKILL") && !leaderExited) exitSignal = "SIGKILL";
            finish();
          }, 2_000);
          if (closed && !signalGroup(0)) finish();
        };

        const abort = (): void => {
          failure ??= new OutcomeError(
            "COMMAND_FAILED",
            "Process was cancelled",
            {
              reason: "CANCELLED",
            },
          );
          stop();
        };

        const append = (
          output: Buffer[],
          chunk: Buffer,
          sink?: ReturnType<typeof outputSink>,
        ): void => {
          if (settled || failure !== undefined) return;
          if (sink !== undefined) {
            try {
              sink.append(chunk);
            } catch (error) {
              outputFailed = true;
              failure = new OutcomeError(
                "COMMAND_FAILED",
                "Process output could not be retained",
                {
                  message:
                    error instanceof Error
                      ? error.message
                      : "Output write failed",
                },
              );
              stop();
            }
            return;
          }
          totalBytes += chunk.byteLength;
          if (totalBytes > maxOutputBytes) {
            failure = new OutcomeError(
              "OUTPUT_LIMIT",
              "Process output exceeded limit",
              { maxOutputBytes, outputBytes: totalBytes },
            );
            stop();
            return;
          }
          output.push(chunk);
        };

        child.stdout.on("data", (chunk: Buffer) => {
          append(stdout, chunk, stdoutSink);
        });
        child.stderr.on("data", (chunk: Buffer) => {
          append(stderr, chunk, stderrSink);
        });
        child.on("error", (error) => {
          failure ??= error;
          if (child.pid === undefined) finish();
          else stop();
        });
        child.stdin.on("error", (error: NodeJS.ErrnoException) => {
          if (error.code !== "EPIPE" && error.code !== "ERR_STREAM_DESTROYED") {
            failure ??= error;
            stop();
          }
        });
        child.on("exit", (code, signal) => {
          leaderExited = true;
          exitCode = code;
          exitSignal = signal;
          stop();
        });
        child.on("close", (code, signal) => {
          closed = true;
          exitCode = code;
          exitSignal = signal;
          if (!signalGroup(0)) finish();
          else stop();
        });
        if (request.timeoutMs !== undefined) {
          timeout = setTimeout(() => {
            timedOut = true;
            stop();
          }, request.timeoutMs);
        }
        request.signal?.addEventListener("abort", abort, { once: true });
        if (request.signal?.aborted) abort();
        if (child.pid !== undefined && request.onSpawn !== undefined) {
          try {
            request.onSpawn(child.pid);
          } catch (error) {
            failure ??=
              error instanceof Error
                ? error
                : new OutcomeError(
                    "COMMAND_FAILED",
                    typeof error === "string"
                      ? error
                      : "Process spawn callback failed",
                  );
            stop();
          }
        }
        if (!stopping) {
          if (request.input !== undefined) child.stdin.end(request.input);
          else child.stdin.end();
        }
      });
      if (stdoutFile !== undefined && stderrFile !== undefined) {
        [result.stdout, result.stderr] = await Promise.all([
          outputTail(stdoutFile),
          outputTail(stderrFile),
        ]);
      }
      return result;
    } finally {
      await Promise.all([stdoutFile?.close(), stderrFile?.close()]);
    }
  }
}

export class FakeProcessRunner implements ProcessRunner {
  readonly requests: ProcessRequest[] = [];
  private readonly responses: Array<
    ProcessResult | ((request: ProcessRequest) => ProcessResult)
  >;

  constructor(
    responses: Array<
      ProcessResult | ((request: ProcessRequest) => ProcessResult)
    > = [],
  ) {
    this.responses = [...responses];
  }

  enqueue(
    response: ProcessResult | ((request: ProcessRequest) => ProcessResult),
  ): void {
    this.responses.push(response);
  }

  run(request: ProcessRequest): Promise<ProcessResult> {
    return Promise.resolve().then(() => {
      this.requests.push(request);
      const response = this.responses.shift();
      if (response === undefined) {
        throw new Error(
          `Unexpected process call: ${request.command} ${(request.args ?? []).join(" ")}`,
        );
      }
      return typeof response === "function" ? response(request) : response;
    });
  }
}

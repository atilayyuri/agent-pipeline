import { spawn } from "node:child_process";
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

export class NodeProcessRunner implements ProcessRunner {
  async run(request: ProcessRequest): Promise<ProcessResult> {
    if (process.platform === "win32") {
      throw new OutcomeError(
        "COMMAND_FAILED",
        "Native Windows process supervision is unsupported; use WSL",
      );
    }
    if (request.signal?.aborted) {
      throw new OutcomeError("COMMAND_FAILED", "Process was cancelled");
    }
    const maxOutputBytes = request.maxOutputBytes ?? 4 * 1024 * 1024;
    if (!Number.isSafeInteger(maxOutputBytes) || maxOutputBytes < 0) {
      throw new OutcomeError("INVALID_INPUT", "Invalid process output limit");
    }
    if (
      request.timeoutMs !== undefined &&
      (!Number.isSafeInteger(request.timeoutMs) ||
        request.timeoutMs < 0 ||
        request.timeoutMs > 2_147_483_647)
    ) {
      throw new OutcomeError("INVALID_INPUT", "Invalid process timeout");
    }
    return await new Promise((resolve, reject) => {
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
        failure ??= new OutcomeError("COMMAND_FAILED", "Process was cancelled");
        stop();
      };

      const append = (output: Buffer[], chunk: Buffer): void => {
        if (settled || failure !== undefined) return;
        totalBytes += chunk.byteLength;
        if (totalBytes > maxOutputBytes) {
          failure = new OutcomeError(
            "COMMAND_FAILED",
            "Process output exceeded limit",
          );
          stop();
          return;
        }
        output.push(chunk);
      };

      child.stdout.on("data", (chunk: Buffer) => {
        append(stdout, chunk);
      });
      child.stderr.on("data", (chunk: Buffer) => {
        append(stderr, chunk);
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

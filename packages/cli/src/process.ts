import { spawn } from "node:child_process";
import { OutcomeError } from "./outcome.js";

export interface ProcessRequest {
  command: string;
  args?: readonly string[];
  cwd?: string;
  env?: Readonly<Record<string, string | undefined>>;
  inheritEnv?: readonly string[];
  input?: string;
  timeoutMs?: number;
  maxOutputBytes?: number;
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
    const maxOutputBytes = request.maxOutputBytes ?? 4 * 1024 * 1024;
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
      });
      let stdout = "";
      let stderr = "";
      let totalBytes = 0;
      let timedOut = false;
      let settled = false;
      let killTimeout: NodeJS.Timeout | undefined;
      const timeout =
        request.timeoutMs === undefined
          ? undefined
          : setTimeout(() => {
              timedOut = true;
              child.kill("SIGTERM");
              killTimeout = setTimeout(() => child.kill("SIGKILL"), 2_000);
            }, request.timeoutMs);

      const append = (current: string, chunk: Buffer): string => {
        totalBytes += chunk.byteLength;
        if (totalBytes > maxOutputBytes && !settled) {
          settled = true;
          child.kill("SIGTERM");
          killTimeout = setTimeout(() => child.kill("SIGKILL"), 2_000);
          if (timeout !== undefined) clearTimeout(timeout);
          reject(
            new OutcomeError("COMMAND_FAILED", "Process output exceeded limit"),
          );
          return current;
        }
        return current + chunk.toString("utf8");
      };

      child.stdout.on("data", (chunk: Buffer) => {
        stdout = append(stdout, chunk);
      });
      child.stderr.on("data", (chunk: Buffer) => {
        stderr = append(stderr, chunk);
      });
      child.on("error", (error) => {
        if (!settled) {
          settled = true;
          if (timeout !== undefined) clearTimeout(timeout);
          if (killTimeout !== undefined) clearTimeout(killTimeout);
          reject(error);
        }
      });
      child.on("close", (exitCode, signal) => {
        if (timeout !== undefined) clearTimeout(timeout);
        if (killTimeout !== undefined) clearTimeout(killTimeout);
        if (!settled) {
          settled = true;
          resolve({
            exitCode: exitCode ?? 1,
            stdout,
            stderr,
            signal,
            timedOut,
          });
        }
      });
      if (request.input !== undefined) child.stdin.end(request.input);
      else child.stdin.end();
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

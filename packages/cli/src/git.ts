import { OutcomeError } from "./outcome.js";
import type { ProcessRunner } from "./process.js";

export class GitAdapter {
  constructor(
    private readonly runner: ProcessRunner,
    private readonly cwd: string,
  ) {}

  private async execute(
    args: readonly string[],
    allowFailure = false,
  ): Promise<string> {
    const result = await this.runner.run({
      command: "git",
      args,
      cwd: this.cwd,
      inheritEnv: ["PATH", "HOME", "LANG", "LC_ALL", "GIT_CONFIG_GLOBAL"],
      timeoutMs: 30_000,
    });
    if (result.timedOut)
      throw new OutcomeError("GIT_FAILURE", "Git command timed out", { args });
    if (result.exitCode !== 0 && !allowFailure) {
      throw new OutcomeError("GIT_FAILURE", "Git command failed", {
        args,
        stderr: result.stderr.trim(),
      });
    }
    return result.stdout.trim();
  }

  async root(): Promise<string> {
    return await this.execute(["rev-parse", "--show-toplevel"]);
  }

  async headSha(): Promise<string> {
    const sha = await this.execute(["rev-parse", "HEAD"]);
    if (!/^[0-9a-f]{40}$/.test(sha))
      throw new OutcomeError("MALFORMED", "Git returned invalid SHA");
    return sha;
  }

  async branch(): Promise<string> {
    return await this.execute(["branch", "--show-current"]);
  }

  async isClean(): Promise<boolean> {
    return (
      (await this.execute([
        "status",
        "--porcelain=v1",
        "--untracked-files=all",
      ])) === ""
    );
  }

  async assertClean(): Promise<void> {
    if (!(await this.isClean())) {
      throw new OutcomeError("DIRTY", "Repository has uncommitted changes");
    }
  }

  async remoteRepository(): Promise<string | undefined> {
    const url = await this.execute(["remote", "get-url", "origin"], true);
    const ssh = /^git@github\.com:([^/]+\/[^/]+?)(?:\.git)?$/.exec(url);
    const https = /^https:\/\/github\.com\/([^/]+\/[^/]+?)(?:\.git)?$/.exec(
      url,
    );
    return (ssh?.[1] ?? https?.[1])?.replace(/\.git$/, "");
  }

  async changedFiles(base: string, head: string): Promise<string[]> {
    const output = await this.execute([
      "diff",
      "--name-only",
      "--no-renames",
      `${base}...${head}`,
    ]);
    return output === "" ? [] : output.split("\n").filter(Boolean);
  }

  async isAncestor(ancestor: string, descendant: string): Promise<boolean> {
    const result = await this.runner.run({
      command: "git",
      args: ["merge-base", "--is-ancestor", ancestor, descendant],
      cwd: this.cwd,
      inheritEnv: ["PATH", "HOME", "LANG", "LC_ALL", "GIT_CONFIG_GLOBAL"],
      timeoutMs: 30_000,
    });
    if (result.timedOut) {
      throw new OutcomeError("GIT_FAILURE", "Git ancestry check timed out");
    }
    if (result.exitCode === 0) return true;
    if (result.exitCode === 1) return false;
    throw new OutcomeError("GIT_FAILURE", "Git ancestry check failed", {
      stderr: result.stderr.trim(),
    });
  }

  async showFile(ref: string, filePath: string): Promise<string> {
    const output = await this.execute(["show", `${ref}:${filePath}`], true);
    if (output === "") {
      throw new OutcomeError(
        "NOT_FOUND",
        `File not found at ${ref}: ${filePath}`,
      );
    }
    return output;
  }
}

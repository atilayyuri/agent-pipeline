import {
  configDigest,
  parseConfigText,
  type PipelineConfig,
} from "./config.js";
import type { GitHubAdapter, GitHubPullRequest } from "./github.js";
import { OutcomeError } from "./outcome.js";

export interface TrustedPolicy {
  repository: string;
  refName: string;
  commitSha: string;
  config: PipelineConfig;
  configDigest: string;
}

function validateIdentity(
  github: GitHubAdapter,
  defaultBranch: string,
  config: PipelineConfig,
): void {
  if (config.project.defaultBranch !== defaultBranch) {
    throw new OutcomeError(
      "MOVED",
      "Remote policy default branch identity does not match GitHub",
      {
        configured: config.project.defaultBranch,
        actual: defaultBranch,
      },
    );
  }
  if (
    config.project.repository !== undefined &&
    config.project.repository !== github.repository
  ) {
    throw new OutcomeError(
      "MOVED",
      "Remote policy repository identity does not match GitHub",
      {
        configured: config.project.repository,
        actual: github.repository,
      },
    );
  }
}

export async function resolveDefaultPolicy(
  github: GitHubAdapter,
): Promise<TrustedPolicy> {
  const defaultBranch = await github.getDefaultBranch();
  const commitSha = await github.resolveCommitSha(defaultBranch);
  const text = await github.getFileAtRef(".agent-pipeline.yml", commitSha);
  const config = parseConfigText(text, `.agent-pipeline.yml@${commitSha}`);
  validateIdentity(github, defaultBranch, config);
  return {
    repository: github.repository,
    refName: defaultBranch,
    commitSha,
    config,
    configDigest: configDigest(config),
  };
}

// Builders use live policy even on repairs; GitHub refreshes a PR's recorded
// base only when its head is pushed. Review and ship stay bound to that base.
export async function resolveBuilderPolicy(
  github: GitHubAdapter,
  prNumber: number | undefined,
): Promise<TrustedPolicy> {
  const policy = await resolveDefaultPolicy(github);
  if (prNumber !== undefined) {
    const pr = await github.getPullRequest(prNumber);
    if (pr.baseRef !== policy.refName) {
      throw new OutcomeError(
        "MOVED",
        "Pull request does not target the live default branch",
        { expected: policy.refName, actual: pr.baseRef },
      );
    }
  }
  return policy;
}

export async function resolvePullRequestBasePolicy(
  github: GitHubAdapter,
  pr: GitHubPullRequest,
): Promise<TrustedPolicy> {
  const defaultBranch = await github.getDefaultBranch();
  if (pr.baseRef !== defaultBranch) {
    throw new OutcomeError(
      "MOVED",
      "Pull request does not target the live default branch",
      { expected: defaultBranch, actual: pr.baseRef },
    );
  }
  const text = await github.getFileAtRef(".agent-pipeline.yml", pr.baseSha);
  const config = parseConfigText(text, `.agent-pipeline.yml@${pr.baseSha}`);
  validateIdentity(github, defaultBranch, config);
  return {
    repository: github.repository,
    refName: defaultBranch,
    commitSha: pr.baseSha,
    config,
    configDigest: configDigest(config),
  };
}

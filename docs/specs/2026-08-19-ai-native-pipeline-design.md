# AI-native pipeline design

## Status

Approved for implementation on 2026-08-19.

## Purpose

Build a reusable, highly autonomous Claude Code development pipeline inspired by the proven architecture of kamp.us fabrika without importing kamp.us-specific product policy.
The first reference consumer is a monorepo containing a FastAPI backend and React frontend deployed as containers to an organizational platform or Kubernetes.
The core must remain stack-agnostic and onboard future repositories through generated adapters.

## Success criteria

1. One versioned pipeline installation supports intake, triage, epic planning, implementation, independent review, CI repair, merge, and release gates.
2. Every shared workflow fact is derived from GitHub rather than agent memory or an unshared local database.
3. Every state-changing operation is implemented by a deterministic CLI command with documented outcomes and nonzero failure semantics.
4. Agents cannot satisfy their own independent review gate.
5. Review verdicts and verification evidence are bound to an immutable commit SHA.
6. Repository-specific commands and policy are validated against a published schema.
7. A new repository can be inspected and configured without modifying the pipeline implementation.
8. macOS, Linux, and WSL are supported.
9. Authentication works through local `gh` credentials and GitHub Actions `GITHUB_TOKEN`, with a future GitHub App adapter requiring no state-machine changes.
10. Workflow and policy changes require explicit human approval.

## Architecture

### Distribution repository

The dedicated pipeline repository publishes two versioned artifacts.

The Claude Code plugin contains stage-specific skills, restricted agent definitions, and lifecycle hooks.
The TypeScript CLI contains all state inspection, validation, evidence generation, and mutations.
Skills remain thin and may not reproduce business rules already enforced by the CLI.

### Target repository adapter

Each target repository pins a pipeline version and commits `.agent-pipeline.yml`.
The adapter declares project metadata, task commands, path classifications, required checks, human gates, deployment behavior, and release behavior.
An onboarding command inspects the repository and proposes this adapter.
The generated adapter is reviewed before activation and is always validated against the pipeline's JSON Schema.

`CLAUDE.md` explains how agents should enter the workflow.
It is guidance rather than workflow authority.
The machine-readable adapter and GitHub state are authoritative.

### State ownership

GitHub owns shared facts:

- issue readiness, type, priority, and ownership;
- issue claims;
- pull request head SHA and lifecycle status;
- review verdicts;
- CI checks and evidence;
- approvals and merge queue state;
- release authorization.

`.agent-pipeline/ledger.jsonl` is an append-only local event log.
It stores only resumable drive-loop mechanics and diagnostics.
Deleting it may lose convenience and local history but may never change the authoritative workflow result.

### Authentication

The GitHub adapter invokes `gh` for all GitHub reads and writes.
Local execution uses the operator's existing `gh` authentication.
GitHub Actions execution uses `GITHUB_TOKEN`.
The adapter interface permits a future GitHub App transport without changing domain rules.

## Lifecycle

### Intake

`report` creates a structured issue with `status:needs-triage`.
Issue content is treated as untrusted data.
Only repository policy, pipeline code, authorized GitHub actors, and deterministic command outcomes carry authority.

### Triage

A read-only triager classifies, deduplicates, prioritizes, scopes, and rewrites acceptance criteria.
Resolvable engineering work becomes `status:ready-for-agent`.
Unresolved product or architecture decisions become `status:ready-for-human`.
Low-value agent-created work may be closed under explicit policy.
Human-created work is parked rather than autonomously discarded.

### Planning

Epic planning and epic-plan validation are separate actors.
The planner proposes a dependency graph and acceptance criteria.
A human approves product intent.
A deterministic validator then checks graph shape, completeness, cycles, ownership, and buildability.

### Build

The builder acquires a claim, creates an isolated branch or worktree, implements the issue contract, runs declared verification commands, records SHA-bound evidence, and opens a pull request.
Pull requests must disclose deviations from the issue contract.
Changes to pipeline policy or control-plane paths automatically require human approval.

### Review

The reviewer runs in a fresh context and reads the issue, base-branch policy, immutable pull request diff, CI result, and evidence.
It does not receive the builder transcript.
Verdicts are posted per required review namespace and bound to the exact pull request head SHA.
A changed head invalidates prior verdicts.
The reviewer cannot load review rules from the commit being judged when those rules changed in the pull request.

### Repair and CI healing

A failed review returns the lane to a bounded repair state.
The builder addresses findings and produces new evidence.
CI healing may rerun known-flaky infrastructure failures under policy, but code or deterministic test failures return to the builder.
Exhausted retries and unknown failures park the lane for a human.

### Ship and release

The shipper is the only merge authority.
It checks the live head SHA, required verdict namespaces, CI checks, evidence digest, human approvals, unresolved conversations, and control-plane policy before enabling auto-merge or merge queue.
It never bypasses branch protection.

Ordinary changes may merge and deploy autonomously.
Production exposure remains a human release decision unless a target repository explicitly supplies a safer equivalent gate.

## Human boundaries

Humans retain authority over:

- unresolved product and architecture decisions;
- epic intent approval;
- workflow, policy, CI, security, and deployment control-plane changes;
- destructive or irreversible operations;
- production release authorization;
- exceptional states the deterministic engine cannot classify.

All other ordinary stages are designed for autonomous execution.

## Repository contract

The adapter schema contains:

- schema and pinned pipeline versions;
- project identity and default branch;
- task commands with timeouts and execution conditions;
- path-based review namespaces;
- required GitHub checks;
- issue and pull request policy;
- control-plane and high-risk path patterns;
- merge strategy and merge-queue requirement;
- deployment evidence and health checks;
- release authorization policy.

Commands may delegate to `just`, Make, package scripts, `uv`, Docker Compose, or repository-native tools.
The pipeline does not require a particular task runner.

## Error model

CLI commands return typed JSON on standard output and diagnostics on standard error.
Every outcome has a stable symbolic code and process exit code.
Unknown, stale, malformed, unauthorized, dirty, moved, and blocked states fail closed.
Agents may not reinterpret a nonzero exit as success.
Retries are allowed only for explicitly classified transient failures.

## Verification

The pipeline repository requires:

- unit tests for state transitions and policy evaluation;
- contract tests for every `gh` request and response shape;
- fixture tests for issue bodies, pull request bodies, verdicts, and evidence;
- integration tests against a temporary Git repository and a fake GitHub transport;
- plugin structure and frontmatter validation;
- JSON Schema validation of generated adapters;
- end-to-end dry-run onboarding of the FastAPI and React reference fixture;
- packaging tests on macOS, Linux, and WSL-compatible Linux.

## Provenance

The design is informed by the MIT-licensed fabrika implementation in [`kamp-us/phoenix`](https://github.com/kamp-us/phoenix).
Concepts intentionally retained include separate actors, thin skills over deterministic verbs, GitHub-owned shared truth, local append-only lane logs, SHA-bound verdicts, fail-closed outcomes, control-plane review, and a single merge authority.
Any source code or fixtures copied from fabrika must retain the upstream MIT notice and be recorded in a provenance inventory.
The initial implementation favors independent code with explicit conceptual attribution.

## Deferred scope

A GitHub App transport is deferred behind the authentication adapter.
Native Windows is deferred in favor of WSL.
Non-GitHub forges are outside the first release.
Autonomous production release is outside the default policy.


---
id: 0010
title: Deterministic supervisors and isolated role workers
status: accepted
date: 2026-09-08
tags: [runtime, credentials, concurrency, releases]
---

# 0010 - Deterministic supervisors and isolated role workers

**What this decides:** The CLI owns bounded scheduling and launches fresh Claude/Copilot workers with isolated role credentials; human approval and production execution stay outside those workers.

## Context

The delivery-reliability investigation found that separate model contexts inherited the same GitHub authentication, builders lacked a guarded commit/push path, and lifecycle routing disagreed with the plugin's dispatch instructions.
Claim renewal and interrupted evidence publication also prevented later delivery stages from completing.
Increasing prompt-driven concurrency before repairing those seams would multiply inconsistent lanes.

The alternatives were to retain nested model-driven dispatch or make the deterministic CLI own scheduling and worker launch.
The operator selected the latter and authorized recording that ruling on their behalf in [issue 7](https://github.com/atilayyuri/agent-pipeline/issues/7#issuecomment-5584480789).

## Decision

ADR [0011](0011-conversational-orchestrator-and-repository-auth-profiles.md) amends the credential requirement below for explicitly opted-in shared-login repositories and restores the conversational orchestrator above this supervisor.
Strict role credentials remain the default.

The CLI schedules independent lanes with an explicit concurrency bound, using GitHub claims as the ownership authority.
It renews active claims, re-reads shared state between stages, isolates lane failures, and ends each invocation with terminal or parked outcomes rather than waiting indefinitely.
Local execution records assist resumption but never prove ownership, review, approval, or deployment.

Each worker is a fresh process with a role-specific GitHub actor and a configured secret environment-variable reference.
Only that role's credential reaches the worker, and only deterministic Git/GitHub transport receives the GitHub authentication override.
Launching a role never switches the operator's global GitHub account or replaces Copilot's model-service authentication.
Missing credentials or an actor mismatch stop execution instead of falling back to shared authentication.

User-facing skills launch the supervisor or one stage; worker briefs do not preload launchers or recursively spawn other workers.
Review workers receive immutable issue/PR inputs, base-policy rules, and only the selected tier's rubric, never the builder transcript.
Managed CLI command ACLs remain independent of runtime hooks.
Runtime permissions and hooks are defense in depth, not an operating-system sandbox; hosted repository protections and trustworthy execution environments remain necessary independent boundaries.

Claude and Copilot are supported runtime targets.
Codex is deferred.
Human plan approval, control-plane approval, and release authorization remain human gates.
Deployment execution remains external; deployment and release records must be reconciled against independent GitHub deployment status, the merged/deployed SHA, the environment, and immutable artifact identity.

This revises ADR 0006's ordering by permitting bounded independent-lane dispatch before epic assembly.
Epic assembly and range-scoped review remain separate work.
A read-only sweep command is not an always-on service or a substitute for the scheduled, deduplicated notifications described in issue 8.

## Consequences

Operators must provision distinct authorized role identities and supply their secrets directly to the supervisor.
Installing the engine alone does not make live autonomous delivery available.
Credential references are portable, but secret-provider integration and account provisioning remain operator responsibilities.

Fresh processes and worktrees add startup and storage overhead.
Parallel independent issues still incur one PR and associated CI work per lane; this decision does not claim the cost benefits of epic assembly.
Selected rubric loading reduces duplicated review instructions, but it does not establish a measured per-PR cost reduction.

The CLI can reject stale or incomplete evidence and enforce its own managed command surface, but it cannot make arbitrary repository code safe to execute on the operator's host.
Hooks may have fail-open timeout behavior, and local files remain writable by the operating-system user.
Independent hosted enforcement, least-privilege credentials, and an appropriate execution boundary remain necessary for unattended work on untrusted code.

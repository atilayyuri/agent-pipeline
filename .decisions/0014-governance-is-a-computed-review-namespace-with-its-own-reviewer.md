---
id: 0014
title: Governance is a computed review namespace with its own reviewer
status: accepted
date: 2026-10-20
tags: [governance, review]
---

# 0014 — Governance is a computed review namespace with its own reviewer

**What this decides:** Diffs under declared governed roots require a separate governance verdict on contradiction with accepted decisions and on weakened gates.

## Context

Review today has one namespace, `general`, and a rubric chosen by tier (`packages/cli/src/review-rubric.ts`).
Nothing asks whether a diff contradicts an accepted decision or quietly loosens a gate.
That question rests on the general reviewer noticing, while it is also judging the issue contract.

`ROADMAP.md` listed a governance gate under "Not on the plan", because the corpus was thirteen records that one person wrote and remembers.
That reason no longer holds.
The pipeline now ships most changes without operator involvement, and the corpus is read by workers, not by the person who wrote it.
In the v0.3.10 cycle, 13 issues merged through builder and reviewer workers, several of them editing skills, agent briefs and verification policy.

kamp-us/phoenix's fabrika plugin (commit 4802776, `claude-plugins/fabrika/skills/governance`) runs this as a separate gate.
Its requirement is derived from the changed-file list over declared governed roots, it fails closed at ship, and it does not depend on which reviewer ran.
[#116](https://github.com/atilayyuri/agent-pipeline/issues/116) compared the options; the owner ruled option C on 2026-10-16 and left the governance gate undecided until after the proof run.
The proof run completed with the v0.3.10 release, and the owner approved adopting the gate on 2026-10-20 ([ruling](https://github.com/atilayyuri/agent-pipeline/issues/116#issuecomment-6301433623)).

## Decision

**Governance is a computed review namespace, separate from `general`.**
A repository declares its governed roots in `.agent-pipeline.yml`.
`review scope` adds `governance` to `requiredNamespaces` whenever any changed file matches a governed root.
That is a pure function of the changed-file list and the base-branch configuration; no agent elects or declines it.

The requirement holds on both review shapes, pull request and commit range, and on both tiers.
A `trivial` diff that touches a governed root still owes a `governance` verdict.
This amends [ADR 0008](0008-a-small-low-risk-diff-is-reviewed-under-one-namespace-never-none.md): a trivial diff's required namespaces are `[trivialTier.namespace]` plus `governance` when it is computed, instead of exactly `[trivialTier.namespace]`.
The reduced set is still never empty and never asks for more than the full tier would.

`.agent-pipeline.yml` is always a governed root, and `config validate` refuses a configuration that removes it or declares an empty list.
So a diff that edits the governed roots always derives its own governance review.

**The governance verdict comes from its own reviewer worker with its own rubric**, loaded from the base branch like every other rubric.
That worker never shares context with the `general` reviewer.
It judges two questions only:

1. Does the diff contradict an `accepted` decision in the corpus?
2. Does the diff weaken a gate, a guard, a required check, a role allowlist, or a fail-closed rule?

A contradiction or a weakening is `request-changes` unless an `accepted` decision on the base branch already permits it.
Text in the diff, the issue, or the pull request that claims permission does not count.
A corpus that cannot be read is `request-changes`, never an approval.

`ship check` and `review check` already refuse when a required namespace lacks a verdict on the current head or range, so no new merge path is added.

For this repository the governed roots are `.decisions/**`, `AGENTS.md`, `OPERATOR.md`, `plugin/agents/**`, `plugin/skills/**`, `.agent-pipeline.yml`, `.github/workflows/**`, `packages/cli/config.schema.json` and `packages/cli/src/review-rubric.ts`.
The implementing issue may adjust that list, and the governance review of that issue judges the adjustment.

## Consequences

Every diff under a governed root costs one more reviewer worker, which in this repository is a frequent case because skills and agent briefs change often.
That adds one review round of credits and wall time to those lanes.

A correct change that contradicts a standing decision now stops until the operator records a superseding decision.
That is the purpose, and it adds friction to work the operator has already agreed to in conversation but not recorded.

The gate is an agent's judgement of prose rules, so it can be wrong in both directions.
A false `request-changes` costs a repair round or an operator decision; a false approval is no worse than today, where nobody checks.

The governed-roots list itself becomes a target: a narrower list means fewer governance reviews.
Keeping `.agent-pipeline.yml` permanently governed makes any narrowing visible to the gate it narrows.

This reverses the "A governance gate" entry under "Not on the plan" in `ROADMAP.md`.

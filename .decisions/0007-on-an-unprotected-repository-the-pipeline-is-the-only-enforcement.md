---
id: 0007
title: On an unprotected repository the pipeline is the only enforcement
status: accepted
date: 2026-09-03
tags: [governance, enforcement, platform]
---

# 0007 — On an unprotected repository the pipeline is the only enforcement

**What this decides:** Branch protection, required checks, enforced CODEOWNERS and a merge queue are absent on a private free-plan repository; the pipeline keeps its own gates, refuses rather than downgrades a declared queue, and documents that it claims no platform backstop.

## Context

The pipeline's merge gate was designed assuming a platform backstop underneath it: branch
protection, required status checks, enforced CODEOWNERS, and a merge queue. `ship` walks its guard
chain and then enqueues, and the README states that the pipeline "parks rather than bypasses a
required feature that GitHub does not expose."

The operator's target repositories are private repositories on a free plan. GitHub answers the
branch-protection API with `403 Upgrade to GitHub Pro or make this repository public`. So none of
those four features exists, and the design's assumption does not hold.

Read precisely, the loss is narrower than "there are no gates". Two of the pipeline's guarantees do
not depend on the platform at all:

- **A verdict binds a head SHA**, and `ship` re-reads the live head before merging. That is
  enforced by the CLI reading GitHub, not by a protection rule.
- **The merge itself is head-pinned.** `mergeWithExpectedHead` passes the expected SHA to GitHub,
  which refuses the merge if the head moved. That is optimistic concurrency enforced by the GitHub
  API, and it works on any plan.

What is genuinely absent is defence against an actor that ignores the pipeline: nothing stops a
direct push to the default branch, nothing makes a status check required, and a CODEOWNERS file is
advisory. The pipeline can still refuse to do the wrong thing; it cannot stop something else doing
it.

## Decision

**On an unprotected repository the pipeline enforces its own gates and claims no platform
backstop, and it says so rather than implying one.**

Accepted as a real limitation, not worked around:

- `ship` keeps its full guard chain. Its guarantees rest on SHA-bound verdicts and the head-pinned
  merge, both of which hold without protection.
- Where `merge.requireQueue` is declared and no queue exists, the honest outcome is a refusal
  naming the missing platform feature. A queue that does not exist is never silently downgraded to
  a direct merge.
- No verb gains a flag that relaxes a gate because the platform is absent. The gates that exist are
  the gates; there is nothing to relax toward.
- Documentation states the enforcement boundary plainly: on an unprotected repository, the pipeline
  is the only thing enforcing pipeline policy, and an actor working outside it is unconstrained.

The operator accepts this for personal private repositories. Moving work to an organisation with a
paid plan, or making a repository public, restores the backstop and requires no change to the
pipeline beyond wiring the reusable workflows.

## Consequences

The threat model shrinks to "the pipeline does not do the wrong thing", and stops covering "nothing
else does the wrong thing either". For a single operator driving their own repositories that is a
reasonable trade, because the population of actors who could bypass the pipeline is one person who
does not want to.

It stops being reasonable the moment a second contributor arrives, or any automation outside the
pipeline gains write access. At that point this decision is the one to revisit, and the remedy is a
plan change rather than a code change.

This repository also has no CI of its own: every workflow under `.github/workflows` is a
`reusable-*` definition intended to be called by a target repository. So a pull request here is
verified by whatever the author ran locally and by nothing else. That is a separate gap from the
protection one, and it is worth closing independently, because the pipeline's own correctness is
the thing every other repository's gates depend on.

Recording this stops a future reader inferring a backstop from the guard chain's thoroughness. A
gate chain that looks exhaustive invites the assumption that something underneath it is also
holding, and on these repositories nothing is.

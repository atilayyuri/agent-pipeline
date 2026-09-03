---
id: 0008
title: A small low-risk diff is reviewed under one namespace, never none
status: accepted
date: 2026-09-03
tags: [review, cost, gates]
---

# 0008 — A small low-risk diff is reviewed under one namespace, never none

**What this decides:** A pure function routes a diff to a reduced review tier under default-deny rules; the tier is off unless a repository enables it, and control-plane, high-risk and never-trivial paths can never be trivial.

## Context

Every pull request took the same review fan-out: one reviewer dispatch per review namespace the
changed paths touch. A one-line documentation fix and a five-hundred-line feature cost the same
number of dispatches, and a reviewer's cost is dominated by the context resident in it rather than
by the size of the diff it reads.

That is what makes an autonomous pipeline unaffordable at volume, and it is the reason a bulk
delegation had to be avoided rather than used. The reference implementation designed this same tier
and then left it switched off, so in practice it kept paying the full cost on every change.

The hazard in fixing it is obvious and worth stating: a cheaper review is a weaker review, and a
mechanism that decides which changes get the weaker one is a mechanism that can be wrong in the
expensive direction.

## Decision

**A small, low-risk diff is reviewed under ONE namespace instead of several. It is never reviewed
by nobody.**

The tier is computed by `classifyTier`, a pure function, from the diff and the repository's own
declaration. No agent classifies anything.

**Default-deny.** The function starts at `full` and reaches `trivial` only when every condition
passes. Any one of these keeps it at `full`:

- the repository has not enabled the tier;
- `trivialTier.namespace` is not declared, or the diff does not touch it;
- a control-plane path changed;
- a high-risk path changed;
- a declared never-trivial path changed;
- more files than `maxFiles`, or more lines than `maxLines`;
- **the changed-line count could not be read.**

That last one is the shape of the whole decision: an unreadable diff must never classify as the
smallest possible one.

**Off unless a repository says otherwise.** `enabled` defaults to `false`, so upgrading the CLI can
never lighten a gate. An enabled tier that names no namespace, or names one that is not a declared
review namespace, is refused by config validation rather than tolerated.

**The reduced set is always a subset.** A trivial diff's required namespaces are exactly
`[trivialTier.namespace]`, which the diff must already touch, so this can never demand a namespace
the full path would not have demanded.

Every disqualifier is reported, not just the first, so `review scope` explains a `full` answer
rather than merely asserting it.

## Consequences

A trivial change costs one reviewer dispatch instead of several, which is what makes handing a batch
of lanes to an orchestrator affordable rather than reckless.

The tier is a real reduction in review coverage, accepted knowingly. A diff of three files and forty
lines gets one verdict where it previously got several, and a defect that only the dropped namespace
would have caught now ships. The bound on that harm is that control-plane, high-risk and
never-trivial paths can never be trivial, so the reduction applies only where the repository has
said the stakes are ordinary.

The thresholds are a guess. Three files and forty lines are defaults nobody has measured against
this operator's actual diffs, and they are the first thing to revisit once there is evidence. They
are config, not code, so revising them costs no release.

Turning the tier on is a control-plane change to `.agent-pipeline.yml`, which means it needs the
operator, which is correct: choosing to review less is a decision about risk appetite and not an
optimisation an agent should reach for.

Nothing here changes what a reviewer does inside the namespace it is given. A shorter prompt for a
trivial review is a separate lever and is not taken here; this decision reduces how many reviews
run, not how carefully each one is done.

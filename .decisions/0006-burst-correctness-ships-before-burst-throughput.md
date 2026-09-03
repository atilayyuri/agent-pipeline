---
id: 0006
title: Burst correctness ships before burst throughput
status: accepted
date: 2026-09-02
tags: [roadmap, bursts, scope]
---

# 0006 — Burst correctness ships before burst throughput

**What this decides:** Concurrency correctness and cold resumption ship first; the trivial tier, cross-project enumeration, epic assembly, parallel dispatch and the stranded-lane sweep are deferred in that order.

## Context

The adoption target is **bursty, multi-project work**: several repositories carried at once, long
stretches of near-zero activity, and short periods where one of them takes an order of magnitude
more change than its own average. The operator moves attention between projects rather than
draining one to completion.

That shape stresses the pipeline in two independent ways, and they are not the same problem.

**Correctness under concurrency.** Several lanes in flight at once, claims held for real
implementation durations, and lanes abandoned when attention moves to another project. The
failure here is silent and it corrupts: two builders on one issue, or an abandoned lane that
reads as fresh work. A dormant stretch makes it worse, because the abandoned lane sits unnoticed
until someone returns to that project.

**Throughput.** One pull request per child means one CI run and one board write per child, most
of them on work no gate has accepted yet, and a full stage fan-out costs the same whether the
diff is one line or five hundred. The failure here is expensive and loud, and it degrades
gracefully: the pipeline is slow and costly rather than wrong.

## Decision

**Correctness under concurrency ships before throughput.** This increment delivers the
correctness and resumption halves and defers the throughput half.

Shipped:

- claim renewal and lapsed-claim reporting (ADR 0005), which is the concurrency correctness fix;
- `handoff`, which is the cold-resumption answer for the gap months;
- the user configuration layer, which is the prerequisite for anything that spans projects;
- the orchestrator surface (ADR 0004).

Deferred, in this order:

1. **A trivial tier**, on by default. It is a prerequisite for running `operate` unattended at
   this volume, not an optimisation.
2. **Cross-project lane enumeration**, reading the project registry the user configuration now
   carries.
3. **An epic assembly branch**: one branch, one pull request, children landing as commits, the
   repair loop staying local.
4. **Parallel lane dispatch.**
5. **A stranded-lane sweep**, which the lapsed-claim reporting from ADR 0005 makes answerable.

The ordering is by dependency, not by value: 2 needs the configuration layer, 5 needs lapsed
reporting, and 3 and 4 both want a lane record richer than a status label.

## Consequences

The next burst is survivable but not yet cheap. Work will land correctly and be resumable across
a gap; it will cost more per change than it should until the trivial tier exists.

Reversing the order would have been worse. A throughput feature built on claims that silently
lapse multiplies a corruption instead of a delay, and a fast pipeline that puts two builders on
one issue is not a faster pipeline.

The deferred list is a commitment recorded where the next session will read it, rather than a
plan held in a conversation. Item 1 is the one to take first, and it should be taken before
`operate` is trusted unattended.

The flat label-derived lifecycle stays for now. Items 3 and 4 will need a richer lane record,
and that is the point at which this decision gets revisited rather than extended.

## Amendment, 2026-09-03 — the readout moves ahead of assembly and dispatch

The deferred list above ordered epic assembly and parallel dispatch ahead of cross-project
enumeration. The operator's own framing corrected that: the role is to **observe and guide an
orchestrator**, not to be one.

Under that framing the original order is wrong, because there is no point optimising the throughput
of a loop nobody can watch. Both of the deferred throughput items make an unobservable loop faster;
the readout is what makes the loop observable at all, and it is also what an orchestrator reads to
choose its own work. One derivation, two readers: an orchestrator picking lanes from a different
derivation than the one its operator is watching gives two answers to one question.

The revised order is:

1. **The board readout** — cross-project lane enumeration, glance-shaped, unreachable projects held
   strictly apart from empty ones.
2. **The orchestrator shell** — a spawn target that drives the lanes it is handed, so the operator
   delegates rather than holding the loop.
3. **A trivial tier**, still the gate before bulk delegation.
4. Epic assembly, then parallel dispatch.

One ruling rides with this: an orchestrator run ends when **every lane it was handed reaches a
terminal state or a park**, and it reports once. The rejected alternative was stopping at the first
park, which sounds safer and is not: one parked lane would hold four healthy ones, and the operator
would be pulled back in on every park, which is being the orchestrator again under another name.
Observation is over the population; a park is reported, never waited on.

---
id: 0004
title: The orchestrator is a surface, and corpus writes are not delegable
status: accepted
date: 2026-09-02
tags: [governance, orchestrator, skills]
---

# 0004 — The orchestrator is a surface, and corpus writes are not delegable

**What this decides:** The pipeline gains four operator-run skills (grilling, graduate, adr, handoff), and recording a decision is refused to every role agent.

## Context

The pipeline shipped ten skills and every one of them is run by a role agent inside the
delivery chain: triage, plan, build, review, ship, heal. There was no surface for the person
above that chain.

The consequence was not a missing feature, it was that the operator's own work had nowhere to
live. A decision reached while steering a session stayed in the session. A proposal was
committed to without its questions being surfaced. A session that ran out of context left its
successor a transcript rather than an artifact. Each of those is the operator's work being
discarded by default.

The gap also had an authority half. Nothing distinguished a read of the decision corpus from a
write to it, so any actor that could reach the corpus could in principle record the rules it
was about to be judged against.

## Decision

**The orchestrator is a first-class surface with four skills of its own**, none of which is run
by a role agent in the delivery chain:

- `grilling` surfaces a proposal's open questions in numbered rounds and answers none of them;
- `graduate` turns one cleared trail into exactly one buildable issue;
- `adr` records a ruling into the corpus;
- `handoff` packs a session so a fresh one continues it.

**Corpus writes are the orchestrator's alone.** `decide list`, `decide show` and `decide scope`
are reads any role may perform, and are declared in the Bash policy's common set. `decide next`
and `decide record` are absent from every role list, so a role agent that tried to record a
ruling is refused by the same enforcement that gates every other command.

`handoff seal` is granted to `builder` and `ci-healer` specifically, because those are the roles
that can be killed mid-work, and a pack authorises nothing.

## Consequences

The operator's output becomes durable by default rather than by discipline. That is the whole
point, and it is the only change here that compounds.

The four skills are invoked by a person and cannot be driven by `operate`, so they are outside
the autonomous loop and will not be exercised by it. They are tested by use, not by the lane
machine.

Granting `handoff seal` to two roles means a role agent can write a comment carrying prose it
authored. The containment is that a pack confers no permission and its asserted half is
untrusted data even to the verb that returns it; the exposure is that a reader who treats a
pack as instruction can be steered by one.

A role agent can now read the rules it is judged under. This is deliberate: a gate whose rules
are unreadable to the thing being gated produces refusals nobody can act on.

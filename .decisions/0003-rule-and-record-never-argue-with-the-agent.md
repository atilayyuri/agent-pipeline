---
id: 0003
title: When the pipeline misbehaves, rule and record; never argue with the agent
status: accepted
date: 2026-09-02
tags: [decisions, governance, process, orchestrator]
---

# 0003 — When the pipeline misbehaves, rule and record; never argue with the agent

**What this decides:** a wrong agent behaviour is repaired by a recorded ruling, not by correcting
the agent in the session where it happened. The correction has to outlive the session or it is not a
correction.

## Context

An agent that behaves wrongly can be told so in the session, and it will comply for the rest of that
session. The next session has never heard the correction. So the same wrong behaviour returns, gets
corrected again, and the operator experiences a pipeline that never learns while spending real
attention on it every time.

This is the failure mode that decides whether a pipeline is owned or fought. Nothing about it is
specific to any one agent or model: session-scoped correction cannot accumulate, because the session
is not a durable surface.

The forcing incident, 2026-09-02: an agent found a real defect, mis-sized its cost by roughly eight
times by conflating a once-per-session context injection with an always-resident system-prompt cost,
and presented two poor remedies as a choice. Correcting that agent's arithmetic in the session would
have fixed one answer. The rule below is what fixes the class.

## Decision

**When the pipeline misbehaves, the repair is a ruling recorded in this corpus.**

Three parts, and the third is the one that gets skipped:

1. **Rule.** Decide what should have happened. One sentence is enough.
2. **Record.** Write the ADR. The ruling is not made until it is written down where a future agent
   will read it.
3. **Point the corpus at the behaviour.** An ADR nothing reaches changes nothing. A behavioural
   ruling lands in a skill, a verb's refusal text, or a gate. The ADR carries the *why*; something
   loaded at runtime carries the *what*.

The corollary for agents, and it is load-bearing: **surface the fork, do not resolve it.** An agent
meeting a genuine decision presents numbered options with their costs and stops. It does not pick
the one it prefers and report the work as done. Options with no recommendation are acceptable;
a resolution presented as a discovery is not.

The corollary for the orchestrator: **a ruling that stays in the session did not happen.** Whatever
was decided in a chat window is lost at the next `/clear`, and the pipeline is entitled to repeat
the behaviour.

## Consequences

The corpus grows from incidents rather than from design sessions, which is the intended growth path.
An ADR written before any incident is a guess; an ADR written after one is a record. Expect the
corpus to look thin early and to stay useful, rather than looking complete early and being ignored.

Ruling has a floor cost: an issue comment plus a pull request. That is deliberate. A correction too
cheap to record is a correction that will need making again.

Not every misbehaviour earns a ruling. A one-off mistake with no class behind it is a mistake. The
test is whether the same wrongness would recur on a different project, which is
ADR [0001](0001-global-decision-corpus-lives-in-this-repository.md)'s routing test applied to
behaviour.

The rule constrains the orchestrator more than it constrains any agent. Arguing in-session is faster
in the moment and always will be. This ADR is what makes the slower path the required one.

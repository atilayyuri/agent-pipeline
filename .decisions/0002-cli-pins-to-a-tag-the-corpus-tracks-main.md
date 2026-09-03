---
id: 0002
title: The CLI pins to a release tag; the decision corpus tracks main
status: accepted
date: 2026-09-02
tags: [decisions, governance, packaging, installer]
---

# 0002 — The CLI pins to a release tag; the decision corpus tracks main

**What this decides:** `install-agent-pipeline.sh` resolves the CLI and plugin from a pinned release
tag, and resolves `.decisions/` from `main`. Behaviour is versioned; the law it runs under is
current.

## Context

The installer pins everything to one ref (`AGENT_PIPELINE_REF`, currently `v0.1.1`) and refuses to
touch a checkout with local changes. That is correct for executable code: an operator wants the
binary that shipped, not whatever `main` happens to hold.

Applied to the decision corpus it produces an absurd cost. Recording a ruling would mean editing a
detached checkout the installer refuses to update, or cutting a release tag. Both make the price of
writing down a decision higher than the price of leaving it in a chat log, which guarantees it stays
in the chat log.

The forcing incident, 2026-09-02: an agent correctly identified that `session-context.mjs` emits its
validation block with no early return when the working directory is not a git repository, then
proposed cutting a release to fix roughly 75 tokens of noise. The proposal was not wrong about the
defect. It was wrong about the vehicle, because the only vehicle available for changing anything in
this repository was a release.

## Decision

**Split the two.**

- **The CLI and the plugin resolve from the pinned tag.** Unchanged. An operator upgrades
  deliberately.
- **`.decisions/` resolves from `main`.** A ruling is global the moment its pull request merges.

An ADR therefore carries a status that distinguishes ruled from enforced (`accepted` versus
`implemented`, per [`README.md`](README.md)). This is not bookkeeping: it is the only thing that
stops the corpus being read as a description of the installed binary.

**Ruled by the operator on 2026-09-03.**

## Consequences

The corpus can be ahead of the code, and that is the accepted cost. An `accepted` ADR describes
what is binding, not what the pinned CLI enforces. Anyone reading the corpus as an account of
current behaviour will be wrong, which is why the status vocabulary is defined before the first
ruling rather than after the first confusion.

Recording a ruling becomes one pull request against `main`, so the cost of writing a decision down
falls below the cost of not doing so. That is the entire point.

A ruling can now reach projects that are running an older pinned CLI. This is desirable for policy
that humans enforce (who approves a release) and a hazard for policy the binary enforces (how a
gate computes scope). An ADR whose enforcement is mechanical should say which CLI version
implements it.

The installer grows a second resolution path and can therefore fail in a new way: corpus fetch
succeeds while tag checkout fails, or the reverse. It must report which half it got rather than
reporting a generic success.

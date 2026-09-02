---
id: 0001
title: The global decision corpus lives in this repository
status: accepted
date: 2026-09-02
tags: [decisions, governance, global]
---

# 0001 — The global decision corpus lives in this repository

**What this decides:** decisions that govern pipeline behaviour live in this repository's
`.decisions/`. Decisions about a project's own code live in that project's `.decisions/`. Two tiers,
split by what the decision governs.

## Context

The pipeline installs onto many repositories and is intended to be one global workflow rather than
per-repository configuration repeated by hand.

Two kinds of decision arise, and they were not distinguished:

- **Project-scoped** — this service uses that database, this API shape is wrong, this module owns
  that concern. Meaningful only inside one repository, and worthless once that repository is gone.
- **Pipeline-scoped** — who may approve a release, when a gate fails closed, what a reviewer is
  forbidden to read, what an agent does when a verb refuses. True in every repository the pipeline
  drives.

Filing the second kind into whichever project happened to surface it strands it. The next project
cannot see it, and the ruling has to be made again from scratch. The observed cost is not the
re-typing, it is that the second ruling silently disagrees with the first and nothing notices.

The alternative considered was a dedicated `atilayyuri/decisions` repository. It separates the
corpus from the code cleanly and survives replacing the pipeline. It was rejected for now: it needs
its own checkout and its own fetch path, and it splits a ruling from the code implementing it across
two pull requests that nothing holds together.

## Decision

**This repository's `.decisions/` is the global corpus.** It is already a GitHub repository under
the operator's own account, already the artifact the installer syncs, and already the home of the
code the rulings govern.

A project repository keeps its own `.decisions/` for project-scoped decisions. Nothing merges the
two directories. A reader resolving "what am I allowed to do here" reads the global corpus for
pipeline behaviour and the project corpus for that project's own choices.

The routing test, when a decision could plausibly be either: **would this still be true on a
different project?** Yes puts it here. No puts it in the project.

## Consequences

A pipeline behaviour ruling and the code implementing it review together in one pull request. That
is the main thing this buys, and it is what the dedicated-repository option gave up.

The corpus ships to every project by riding the installer, so a ruling reaches other projects on
their next sync rather than immediately. ADR
[0002](0002-cli-pins-to-a-tag-the-corpus-tracks-main.md) is what keeps that lag small.

This repository now carries two audiences in one tree: the pipeline's implementation and the law
that pipeline runs under. Its own control-plane paths must cover `.decisions/`, or a diff could
weaken the law that governs it while presenting as an ordinary code change.

Should the corpus outgrow this home — most likely by being needed somewhere the pipeline is not
installed — the migration is a directory move plus a fetch path, and this ADR is what gets
superseded.

---
id: 0012
title: Range-scoped review binds a commit range by content
status: accepted
date: 2026-10-15
tags: [review, epic, artifacts]
---

# 0012 - Range-scoped review binds a commit range by content

**What this decides:** A child commit range is reviewed and verified by a digest of its content, through separate range artifacts that never substitute for pull request artifacts.

## Context

Every review verdict, verification record, and build record so far binds a pull request at one head SHA.
Epic assembly (#6) lands each child issue as commits on one epic branch with no pull request.
A failed child repairs locally with no push and no CI run, so a child review must work from local Git objects only.
Epic branches are rebased whenever the default branch moves, which changes every commit SHA without changing what the child contributed.
A verdict bound to a head SHA would be voided by every such rebase, and a verdict bound to nothing would survive real content changes.
Issue #10 asks for a second review shape that binds a commit range, keeps the pull request path unchanged, and keeps reviewer independence.

## Decision

Range artifacts are separate kinds, not new versions of the pull request kinds.
`range-record`, `range-evidence`, and `range-verdict` each start at version 1 with their own markers and strict schemas.
Each carries `range: { branch, baseSha, headSha, contentDigest }`, the child issue, `policySha`, `configDigest`, and the same actor and worker fields as its pull request counterpart.
The pull request readers therefore never see a range artifact, and the range readers never see a pull request artifact.
Range artifacts are posted on the child issue because there is no pull request.

A range binds its content through a SHA-256 digest over a canonical `base..head` diff.
The diff is produced with every byte-affecting option pinned on the command line, including prefixes, quoting, algorithm, context, renames, external drivers, textconv, submodule format, and an empty attribute source, so user, repository, and worktree configuration cannot change it.
The diff is written to Git-owned state and hashed from its exact bytes, not from decoded process output.
Normalization is header-aware.
In a file section with text hunks, the `index` line is dropped because whole-file blob ids change when a rebase edits unrelated lines of the same file.
Each hunk header keeps its start lines and line counts and drops only the function-context suffix.
Hunk text alone cannot tell identical blocks apart, so without start lines an approved change could move to another identical block and keep its digest.
A file section with no text hunks, such as a binary change, keeps its full-index `index` line so the blob ids bind the content.
The digest input starts with the format tag `agent-pipeline-range-diff:v1` so the format can evolve, and an empty diff is refused.

Range validation is local and offline.
The branch must exist locally, base and head must be full SHAs present locally, base must be a strict ancestor of head, head must be on the branch, and the range must contain no merge commits.

A range is judged under the live trusted default-branch policy.
Range artifacts record `policySha` as provenance, and consumers accept them when their `configDigest` equals the live policy's `configDigest`.
A range binds code by content, so it binds policy by content too.
Comparing `policySha` would void every child verdict whenever the default branch moves, which is the usual reason to rebase an epic branch, and would defeat the content binding.
Claims keep their existing validation.

The two shapes never substitute for each other.
`review scope`, `review prepare`, and `review post` take either `--pr <n>` or the full range `--issue <n> --branch <b> --base <sha> --head <sha>`, and mixing or omitting both is `INVALID_INPUT`.
`review scope` reports `shape: "pull-request"` or `shape: "range"`.
The new read-only `review check` gates a range, and `ship check` remains the only pull request gate.
A pull request verdict never satisfies `review check`, and a range verdict never satisfies `ship check`.

Range review reads only local Git objects.
`review prepare` for a range fetches the immutable base and head from the repository's own common object directory into the isolated review store, never from the remote.
Builder and reviewer worktrees share one object store on one machine, so unpushed child commits are reviewable.

## Consequences

A rebase that preserves a child's changed lines and where they land keeps its record, evidence, and verdicts current, and any change to its content voids them.
A rebase that inserts or removes lines above a child's hunk in the same file shifts the hunk, changes the digest, and requires a new review, which fails closed.
A rebase that changes context lines within three lines of a child's hunks changes the digest and requires a new review, which fails closed.
Context lines remain part of the digest, so the reviewer judges the same surrounding code the builder verified.
`$GIT_COMMON_DIR/info/attributes` cannot be disabled from the command line, but every worktree shares it, and a change to it can only produce a different digest, never a shared one.
The empty attribute source requires Git 2.40 or later.
Range independence compares GitHub actors and managed worker runs from trusted artifacts, and local commit authors are not compared because they are not GitHub logins.
The pull request path is unchanged except for the added `shape` field.
Changing the canonical diff format requires a new format tag and invalidates digests made under the old one.

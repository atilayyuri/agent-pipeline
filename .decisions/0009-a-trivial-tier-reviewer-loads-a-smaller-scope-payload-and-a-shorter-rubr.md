---
id: 0009
title: A trivial-tier reviewer loads a smaller scope payload and a shorter rubric
status: accepted
date: 2026-09-03
tags: [review, cost]
---

# 0009 — A trivial-tier reviewer loads a smaller scope payload and a shorter rubric

**What this decides:** Whether a trivial-tier review also reduces what a reviewer reads, not only how many reviewers run

## Context

ADR 0008 reduced how many reviewers a trivial diff dispatches to: one namespace instead of several.
It explicitly left untouched what each dispatched reviewer reads, naming that a separate lever.

That gap is issue #9. A reviewer's cost is dominated by the context resident in it, not by the size
of the diff it reads. `review scope` returns the same payload shape on every tier, and
`plugin/skills/review/SKILL.md` gives every reviewer the same depth of instructions, so a trivial
diff that already needed one dispatch instead of four still loaded the same review context that
dispatch would have used on a full-tier diff.

Two things were measured directly rather than assumed, both against the actual code path, not a
sketch of it.

**The `review scope` payload.** Running `commandReviewScope` against a fixture PR (one file changed,
four lines, a namespace declared trivial-eligible, and a representative 267-byte PR description) and
comparing the JSON `data` object byte-for-byte between an otherwise-identical trivial-tier config and
full-tier config:

- trivial payload: 625 bytes
- full payload: 872 bytes
- reduction: 247 bytes, 28.3%

The gap is almost entirely the PR body (`untrusted.body`), plus the smaller `namespaces` list a
trivial diff carries. Both are dropped or collapsed only on the trivial tier; every field a gate
reads is unchanged in size and value on both tiers.

**The rubric text in `plugin/skills/review/SKILL.md`.** The skill now states a separate checklist
per tier under "## Depth by tier". Measuring the two checklists directly from the committed file:

- full-tier checklist: 334 bytes
- trivial-tier checklist: 205 bytes
- reduction: 129 bytes, 38.6%

Both numbers come from scripts run against the actual compiled CLI output and the actual committed
SKILL.md text, not invented figures.

## Decision

**A trivial-tier reviewer loads a smaller `review scope` payload and a shorter rubric. Neither
change touches what a gate depends on, and a reduced review is still a real one.**

`classifyTier` is unchanged and is still the only place a diff is classified. `commandReviewScope`
now reads its own answer (`scope.tier.tier === "trivial"`) and trims two things when it is trivial:

- `namespaces` collapses to `requiredNamespaces` (already the single trivial namespace) instead of
  every namespace the diff happens to touch, unless the caller explicitly requested a namespace.
- `untrusted` drops `body` and keeps only `title`.

`headSha`, `baseSha`, `policySha`, `configDigest`, `requiredNamespaces`, `evidenceDigest`, and
`disallowedReviewers` are returned exactly as before on every tier. Nothing about the verdict
format, its SHA binding, or reviewer independence changes.

`plugin/skills/review/SKILL.md` gains a "## Depth by tier" section naming a full-tier checklist and
a shorter trivial-tier checklist, keyed off `data.tier` from `review scope`. The skill reads which
tier it is on; it never computes one. Both checklists end the same way: a reduced review can still
return `request-changes`, and `trivial` is never permission to omit a verdict.

## Consequences

A trivial-tier reviewer now sees less: 247 fewer bytes in `review scope`'s payload and a checklist
129 bytes shorter, on the measured fixture. Real repositories will vary; a PR with a longer
description sees a bigger drop from the dropped `body`, and one with a one-line description sees
almost none. The namespace-list collapse only matters at all when a trivial diff's files happen to
be covered by more than one declared namespace; in a repository with few namespaces this lever does
close to nothing.

**What this costs.** The trivial-tier reviewer no longer sees the PR's own narrative description. A
change whose only account of *why* it exists lives in that text is now judged on the diff and its
required namespace alone. That is deliberately the same bet ADR 0008 already made when it dropped
from several reviewers to one: it is bounded by the same fence, so it only applies to a diff that is
already small, low-risk, and outside every control-plane, high-risk, and never-trivial path.

The shorter rubric is a real reduction in review depth, not only in context size: a trivial reviewer
is explicitly told to check correctness and test coverage and to skip cross-namespace and
architectural analysis. A defect that only that analysis would have caught, on a diff wrongly
believed to be low-risk, now ships. The bound is the same one already accepted in ADR 0008: this
path is unreachable for anything the classifier calls high-risk, control-plane, or never-trivial.

Two rubrics living in one file is one more thing to keep in sync by hand; a future edit to the full
checklist that should also apply to the trivial one is a manual copy, not something the schema or
validator enforces.

The measured numbers are fixture numbers, not a production average. Nobody has yet measured this
against a real corpus of this repository's own trivial-tier PRs, so the true savings at scale remain
unverified until that data exists.

## Amendment, 2026-09-03 — the body's `## Deviations` section is never dropped

The first implementation dropped the whole pull request body on the trivial tier, keeping only the
title. That reads as trimming narrative, and for most of the body it is. But `build open-pr`
appends the builder's `--deviations` argument into that body as a `## Deviations` section, so
dropping the body dropped the builder's own disclosure that it departed from the issue contract.

That is the one thing a reviewer must read regardless of diff size. Hiding it would have made a
trivial review a **weaker** gate rather than a cheaper one, which is the exact failure this
decision's fourth criterion exists to forbid.

`deviationsFrom` now extracts that section and the trivial payload carries it beside the title. The
narrative before it is still dropped, so most of the saving stands; a disclosure is never traded for
bytes.

**CI did not catch this, and could not have.** Every mechanical check passed: format, lint, types,
the full suite, the build, three validators. Nothing tested that a reviewer can still see a
disclosure, because the reduction was new and its risk was semantic rather than structural. The
lesson is not that CI is weak — it is that a green pipeline proves the code does what the tests say,
never that the tests ask the right question. A change that removes information from a gate needs a
test that the gate can still see what it must.

## Implementation correction, 2026-09-08

The rubric figures above compared two subsections of one preloaded skill, not the total instructions loaded by a reviewer.
Because both subsections were preloaded, their size difference did not demonstrate reduced loaded context or per-PR cost.
The historical payload measurements also describe their original fixture and must not be treated as current output-size guarantees.

The corrected implementation stores the two rubrics separately and returns only the selected one as `review scope`'s `data.rubric`.
Worker briefs no longer preload the user-facing review launcher.
Both tiers retain the originating issue contract and the builder's disclosed deviations; reducing required namespaces does not remove those review obligations.

This implements the existing decision to load less, rather than approving weaker evidence or a new review bypass.
Measured runtime cost and equivalent review outcomes are still needed before claiming savings per PR.
The surrounding worker and supervisor boundaries are recorded in [ADR 0010](0010-deterministic-supervisors-and-isolated-role-workers.md).

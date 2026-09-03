# Decisions

The global decision corpus for the pipeline itself.

A decision lands here when it governs **how the pipeline behaves** in every repository it is
installed on.
A decision about one project's code or product belongs in that project's own `.decisions/`, not
here (ADR [0001](0001-global-decision-corpus-lives-in-this-repository.md)).

## Discovery

There is no committed index.
`ls .decisions/` is the map: the `NNNN-slug` filenames are the titles, and each file's frontmatter
carries `id`, `title`, `status` and `date`.
Open a file when you need the reasoning.

A committed index is a second source of truth that drifts from the directory it describes, and
keeping it honest costs a guard nobody wants to maintain.

## Status vocabulary

| Status | Means |
|---|---|
| `proposed` | Written, not ruled on. Carries no authority. |
| `accepted` | Ruled. Binding on every repository, whether or not the code implements it yet. |
| `implemented` | Ruled, and the pinned CLI enforces it. |
| `superseded` | Replaced. The frontmatter names the ADR that replaced it. |

`accepted` and `implemented` are deliberately separate.
The corpus tracks `main` while the binary pins to a release tag (ADR
[0002](0002-cli-pins-to-a-tag-the-corpus-tracks-main.md)), so an accepted decision can describe
behaviour the installed CLI does not have yet.
Reading `accepted` as "already enforced" is the one misreading this vocabulary exists to prevent.

## Recording one

An ADR is the output of a ruling, never a substitute for one.

1. The agent surfaces a genuine fork as numbered options on a GitHub issue, and does not choose.
2. You pick an option **in an issue comment**, with a sentence of reasoning.
3. The ADR transcribes the ruling and links that comment.

The comment is load-bearing.
A ruling that lives only in a chat session cannot be cited six weeks later by an agent that has
never met you.

## Format

Frontmatter, then a `**What this decides:**` line, then `## Context`, `## Decision`, and
`## Consequences`.

Context states the problem and the incident that surfaced it.
Decision states what is now true.
Consequences state what this costs, including what it makes harder.
An ADR with no cost recorded is usually an ADR that has not been thought through.

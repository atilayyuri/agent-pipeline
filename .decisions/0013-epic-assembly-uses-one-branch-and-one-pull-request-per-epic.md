---
id: 0013
title: Epic assembly uses one branch and one pull request per epic
status: accepted
date: 2026-10-15
tags: [epic, lanes, review]
---

# 0013 - Epic assembly uses one branch and one pull request per epic

**What this decides:** An approved epic runs as one lane on one branch, its children land there as separately reviewed commit ranges, and it ships as one pull request.

## Context

ADR 0006 item 3 called for an epic assembly branch: one branch, one pull request, children landing as commits, and the repair loop staying local.
It said that item needed a richer lane record and that ADR 0006 would be revisited when it was built.
This decision revisits ADR 0006 item 3.

Before this change, epic planning ended at a checked plan and the note "operator must materialize scoped child issues".
Nothing linked a child issue to its epic, so each child would have run as its own lane with its own branch, pull request, push and CI run.
ADR 0012 added range-scoped review: range records, range evidence and range verdicts that bind a commit range on one branch by content digest, plus `review check` as the gate that a range has every required independent approval.
ADR 0010 kept epic assembly and range review as separate work, and ADR 0012 supplies the review half.

## Decision

1. The epic issue's own lane is the epic branch.
   The epic runs as a normal lane: its claim, its branch `agent-pipeline/issue-E-<nonce8>`, its worktree, one build record and one pull request that closes it.
   Children land as commits on that branch, so there is no second branch kind and no new lane record file.
   Each child still gets its own claim, acquired by the supervisor with the epic lane's nonce, so the range record, evidence and verdict checks from ADR 0012 apply unchanged.
2. Trusted linkage comes from `epic materialize --epic E [--dry-run]`.
   Only a configured human approver who holds no agent role may run it.
   It requires the current trusted plan, a current human approval and an independent approving plan verdict for the same plan digest, using the existing epic-plan readers.
   For each task in plan order, respecting dependencies, it adopts the child issue that already carries a trusted `epic-child` comment for this epic, task and digest, or creates the issue and posts that comment.
   A new child starts as `status:ready-for-human` and moves to `status:ready-for-agent` only after its link is posted, because every child guard keys on the link; an interrupted run leaves no unlinked child an agent could route, claim or open alone, and the rerun adopts that child by its author, title and body.
   It then posts, or keeps, one `epic-children` comment on the epic listing every task and child issue.
   Once a run completes, a rerun creates nothing, and a child bound to a different plan digest is a conflict the operator resolves.
   A child in the current `epic-children` record that is closed or no longer linked to its task blocks the run, so a child closed by hand is never recreated.
   Readers trust both artifacts only from human approvers and only when the digest equals the current approved and checked plan digest.
3. Routing for an epic in `operate next-state`.
   Non-epic issues route exactly as before.
   An approved and checked plan without current children stops and waits for a human to run `epic materialize`.
   Before the epic has a pull request, routing walks the children in order from the trusted base and acts on the first child whose range has not passed `review check`: a child that needs building routes the builder with the child and its base in the target, and a child in review with a current range on the epic branch routes the reviewer with a range target.
   When every child passed and the ranges tile the branch, routing sends the builder to push and open the single pull request.
   Once the pull request exists, the epic routes like any single-issue lane.
   A linked child never routes on its own: `operate next-state` on a child returns a stop that names the epic.
   The scheduler accepts a reviewer route that carries a range and no pull request, and still rejects a reviewer route with neither.
4. The open-pull-request gate for an epic.
   `build open-pr` for a trusted epic walks the branch from the trusted base.
   For each child in order it finds the child's trusted range on this branch that starts at the cursor and ends at or before HEAD, requires `review check` to pass for it, and moves the cursor to its head.
   The cursor must end at HEAD, so a gap, an out-of-order child, a child without an approving verdict and commits after the last child are all refused, with the first failing child in the error data.
   On success the pull request body lists each child's range and content digest and closes the epic and every child, the children move from review to ready-to-ship, and the rest of open-pr is unchanged.
   `build push` and `build open-pr` for a linked child are refused, so a child never ships alone.
5. Ship.
   The ship gate stays the whole-pull-request gate: checks, one independent whole-PR review of the epic's pull request, and human approval for control-plane or high-risk paths.
   That review is the single review of the whole pull request before the single merge.
   When the epic's pull request merges, both `ship enqueue` and the merged-observation path record `merged` on the epic and on every linked child.

A `request-changes` range verdict moves the child to repair, and the builder repairs it on the epic branch with no push and no CI run.
Only the first unfinished child is active, so a repair only rewrites the last range.
A rewrite of the epic branch keeps a child's verdict only when the child's range digest is unchanged.
Since ADR 0012's digest keeps each hunk's start lines, that means the child's changed lines and hunk starts stayed the same; other files and lines below a hunk may change.
The open-pr gate then finds the child's range by content when no record starts at the cursor with a head on the branch.

## Consequences

- An epic costs one branch, one push sequence, one CI run per pull request head and one merge, while each child still gets its own independent review.
- Plan currency is tied to the default-branch policy commit, and claims are read against the current policy.
  When the default branch moves, the plan stops being current and routing returns to the planner; proposing the same plan again restores it.
- The epic lane's base is the trusted default-branch commit when the branch descends from it, and otherwise the merge-base.
  If every child passed but the branch no longer descends from the current default branch, routing stops and asks for a rebase.
  There is no automated rebase of an epic branch yet.
- A rebase or rewrite that shifts lines above a child's hunk voids that child's range verdict and fails closed.
  Routing stops on the first such child with a message naming the recovery: a human parks the child and returns it to ready-for-agent, because the lifecycle has no direct review to ready-for-agent transition.
  The builder then records a new range for that child and it goes through range review again.
  Routing does not do this automatically, because the builder's range record uses the branch head, so re-recording an earlier child while later children's commits sit above it would fold those commits into its range.
  Recovering an earlier child therefore means rebuilding the branch from that child onward, and any later child whose hunks shift needs a new range review as well.
- Ship reads the linked children from the trusted `epic-children` comment without re-checking plan currency, because the merged pull request already passed the open-pr gate against a current plan.
- The merge-queued state is mirrored onto the children as well as merged, so their labels follow the epic's pull request.
- Child detection fails closed: any trusted `epic-child` comment marks an issue as a child, even when its plan is no longer current, so a child never falls back to a single-issue lane.
  An epic whose children were materialized for another plan stops rather than routing as a single issue.
- `operate next-state` now reads issue comments for every issue to detect a linked child, which adds one read per routing call.
- The managed worker gets `AGENT_PIPELINE_EPIC`, `AGENT_PIPELINE_BRANCH`, `AGENT_PIPELINE_RANGE_BASE` and `AGENT_PIPELINE_RANGE_HEAD`, and the bash policy binds `--branch`, `--base` and `--head` to them when they are set.
- Single-issue lanes are unchanged: one issue, one branch, one pull request.

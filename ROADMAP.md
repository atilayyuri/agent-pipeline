# ROADMAP.md

**This is the roadmap for the pipeline itself** — the tool in this repository. Not for any session, and not for the projects the pipeline drives.

Three things that are easy to confuse:

| Thing | Where its plan lives |
| --- | --- |
| **A session** | Nowhere. Sessions are disposable, which is why this file exists. |
| **This pipeline** | Here. |
| **A project the pipeline drives** | That project's own issues, and its own roadmap if it wants one. |

The same two-tier split as `.decisions/`: what governs the pipeline lives here, what belongs to a project stays in that project.

---

The ordered plan. **This file is the plan** — not a chat message, not a summary at the end of a session.

If a session proposes work in a different order, that session is wrong or this file is out of date, and one of them gets fixed. Nothing is "next" because it came up in conversation.

Every item below is a GitHub issue, so it also shows up in `agent-pipeline board`.

---

## Done

| # | What | Where |
| --- | --- | --- |
| #210 | Release v0.3.11: bump the version strings | [PR #211](https://github.com/atilayyuri/agent-pipeline/pull/211) |
| — | Decision corpus, two tiers, writes refused to agents | ADR 0001, 0002 |
| #206 | Deduplicate byte-identical same-id decisions across tiers in unscoped `decide show` and `decide list`, including managed worktrees; preserve conflicts for differing contents and explicit tier reads | Decision corpus commands |
| — | The rule that makes it accumulate: rule and record | ADR 0003 |
| — | Operator skills: `grilling`, `graduate`, `adr`, `handoff` | ADR 0004 |
| — | Renewable claims; a lapsed claim is a proven negative | ADR 0005 |
| — | `board`: cross-project readout, unreachable ≠ empty | ADR 0006 amendment |
| - | CLI supervisor replaces the prompt-driven orchestrator shell | ADR 0010 |
| — | Opt-in trivial tier, default-deny | ADR 0008 |
| — | Three entry points: README, OPERATOR, AGENTS | — |
| #3 | This repository verifies its own pull requests, green on PR #2 | roadmap item 1 |
| #4 | `repository doctor` reads what GitHub actually enforces | roadmap item 2, ADR 0007 amendment |
| #5 | `onboard` writes an `AGENTS.md` into the target repository | roadmap item 3 |
| #7 | Bounded parallel independent lanes, fresh Claude/Copilot workers, scoped credentials | ADR 0010 |
| #9 | Only the selected review rubric is loaded; issue contract and deviations remain visible | ADR 0009 implementation correction |
| #10 | Range-scoped review verdicts bind commit ranges by content | [PR #70](https://github.com/atilayyuri/agent-pipeline/pull/70), [ADR 0012](.decisions/0012-range-scoped-review-binds-a-commit-range-by-content.md) |
| #6 | Epic assembly uses one branch and one pull request per epic | [PR #75](https://github.com/atilayyuri/agent-pipeline/pull/75), [ADR 0013](.decisions/0013-epic-assembly-uses-one-branch-and-one-pull-request-per-epic.md) |
| #8 | Scheduled sweep for abandoned work | [PR #62](https://github.com/atilayyuri/agent-pipeline/pull/62) |
| #88 | Remove read-only stage checkouts when a lane run ends | [PR #90](https://github.com/atilayyuri/agent-pipeline/pull/90) |
| #92 | Triage unlabelled issues | [PR #95](https://github.com/atilayyuri/agent-pipeline/pull/95) |
| #93 | Move shipped roadmap work to Done | [PR #94](https://github.com/atilayyuri/agent-pipeline/pull/94) |
| #96 | Expose Claude file tools | [PR #98](https://github.com/atilayyuri/agent-pipeline/pull/98) |
| #89 | Retire merged builder lanes | [PR #99](https://github.com/atilayyuri/agent-pipeline/pull/99) |
| #102 | Ignore interrupted test workspaces | [PR #104](https://github.com/atilayyuri/agent-pipeline/pull/104) |
| #97 | Fail builder stages that produce no change | [PR #105](https://github.com/atilayyuri/agent-pipeline/pull/105) |
| #100 | Retry transient claim renewals within live leases | [PR #107](https://github.com/atilayyuri/agent-pipeline/pull/107) |
| #103 | Expose dirty continuation inventory to builders | [PR #108](https://github.com/atilayyuri/agent-pipeline/pull/108) |
| #106 | Reject no-op repair builder stages | [PR #110](https://github.com/atilayyuri/agent-pipeline/pull/110) |
| #111 | Document the sealed handoff lifecycle | [PR #113](https://github.com/atilayyuri/agent-pipeline/pull/113) |
| #114 | Document builder command and source boundaries | [PR #117](https://github.com/atilayyuri/agent-pipeline/pull/117) |
| #101 | Release v0.3.9: bump the version strings | [PR #119](https://github.com/atilayyuri/agent-pipeline/pull/119) |
| #132 | Size Copilot background waits to trusted command/setup timeouts and fail stages with unfinished background work | Managed runtime and builder brief |
| #157 | Release v0.3.10: bump the version strings | [PR #160](https://github.com/atilayyuri/agent-pipeline/pull/160) |
| #125 | Durable, separate retry budgets: 3 rejected repair rounds and 3 infrastructure failure laps by default | [PR #133](https://github.com/atilayyuri/agent-pipeline/pull/133) |
| #134 | Authenticate human-only commands independently of project worker/operator profiles | [PR #152](https://github.com/atilayyuri/agent-pipeline/pull/152) |
| #139 | Recover builder base conflicts through guarded sync | [PR #153](https://github.com/atilayyuri/agent-pipeline/pull/153) |
| #158 | Preserve changed-file routing through scoped verification and support older CLIs | [PR #159](https://github.com/atilayyuri/agent-pipeline/pull/159) |
| #120 | Handoff reads re-derive current ground, report drift, preserve missing local baselines and the sealed schema for compatibility in both directions, and flag closed or merged PRs and absent remote branches at read time; sealing still permits detached checkouts and omits unavailable branch/head fields | [PR #165](https://github.com/atilayyuri/agent-pipeline/pull/165) |
| #121 | Let a successor claim a handoff pack; repeat nonces resume, different nonces stop with holder details, and reads expose `none`, `sealed`, or `claimed` | [PR #183](https://github.com/atilayyuri/agent-pipeline/pull/183) |
| #127 | Record AI credits per stage and enforce repository spend caps | [PR #164](https://github.com/atilayyuri/agent-pipeline/pull/164) |
| #141 | Warn before a role token expires | [PR #163](https://github.com/atilayyuri/agent-pipeline/pull/163) |
| #150 | Recover repair builds that committed without pushing | [PR #162](https://github.com/atilayyuri/agent-pipeline/pull/162) |
| #187 | Let managed workers read retry budgets during their own running stage without exempting foreign or malformed records | Supervisor-bound stage identity |

---

## Next

| # | What | Boundary |
| --- | --- | --- |
| #122 | Reject handoff packs that reference unreachable work | Check successor reachability when sealing the pack. |
| #184 | Review operator-authored pull requests through human-only `operate bind --issue NUMBER --pr NUMBER [--dry-run]` | Require the author to be a configured human approver and the body/GitHub references to close exactly the issue. Head/policy-bound operator lanes use independent review, required CI and unchanged shipping/approval gates; repairs and stale heads stop for the operator, never a builder. Decision recording remains human-only. See [the flow](OPERATOR.md#review-a-pull-request-you-authored). |
| #167 | Read-only `test-audit` operator skill for explicitly scoped, evidence-backed test findings | No file edits or test runs; only operator-selected, ready batches are filed after a report dry-run. Plugin validation rejects editing tools for read-only skills. |
| #168 | Read-only `architecture-audit` operator skill for one explicit repository-relative folder | Three lenses and a smell catalog ground findings in source and standing rulings; one issue per explicit operator pick after a report dry-run. No file changes, branches, commits, direct GitHub calls, or subagents. |
| #169 | Read-only `deslop-comments` operator skill for explicit files or one folder | CUT, COLLAPSE, REHOME, and KEEP verdicts preserve protected comments and reasons; only operator-picked, comment-only cleanup groups are filed after a report dry-run. Unhoused reasons go to `adr` before cleanup. |
| #185 | Run the plugin validator locally for every `plugin/` change | Preserve changed-file scoping, propagate validator failures, and test an inventory of local integrity-job coverage and CI-only reasons. |
| #170 | Governance gate: a computed `governance` review namespace with its own reviewer | Required for diffs under declared governed roots on both tiers and both review shapes; judges only contradiction with accepted decisions and weakened gates. See [ADR 0014](.decisions/0014-governance-is-a-computed-review-namespace-with-its-own-reviewer.md). |
| #186 | Give CI-routed builders the failure details | Read-only `build ci-findings` delivers exact-head check names/run IDs and each check's own job's failing-step log tails (4,096 bytes per step) in untrusted repair briefs without changing sync/recovery. Cap the full findings JSON at 32,768 UTF-8 bytes; report overflow as unreadable with `omittedChecks`, retaining the readable prefix. Isolate unreadable sibling job logs; distinguish present, empty and unreadable findings, including unreadable logs while sibling jobs run, and reproduce the failing command before pushing. Missing support on older CLIs is explicitly unavailable: capability-check help and the stage allowlist, stop CI repairs for CLI/plugin alignment, and never bypass the CLI. |
| #192 | Route stale PR heads to a builder synchronization stage even without a current verdict | Check base freshness before CI/review routing; keep reviewer and shipping `STALE` refusals and the active merge-queue exception. |
| #200 | Let an approved PR behind the base synchronize from `ready-to-ship` without human retriage | Require a clean published head and guarded sync, reopen `review` before builder changes, and require fresh approval on the published merge head; preserve merge-queue behaviour. |
| #198 | Persist cancelled stage outcomes and count unfinished stages from lapsed or released claim lanes as machinery failures | Preserve strict v1 retry records, fail closed on live or ambiguous claims, and retain the machinery budget. |
| #205 | Distinguish GitHub primary/secondary rate limits from transient failures | Return `RATE_LIMITED` with the reported reset, report waiting lanes including worker-reported stops, and use bounded reset-aware stage/claim cleanup rather than sub-second retries. Recognize HTTP 429 statuses, not URL resource numbers; preserve network/deadline read retries and ambiguous-write read-back. Preserve `needs-operator` for unpersisted stage outcomes and existing retry/spend stops even if claim release remains rate limited. |
| #190 | Preserve in-flight builder edits when the trusted base advances | Scoped commits and managed dirty continuations synchronize through Git-owned snapshots with temporary indexes restricted to local snapshot operations; conflicts route to a builder in the same worktree, and publication still requires a trusted-base descendant and fresh evidence. |
| #176 | Scan pull-request, merge-group and main-push commits with pinned, checksum-verified gitleaks | Read-only `Secret scan` job with redacted findings, tested fail-closed ranges and required aggregation. Local/full validation run `pnpm test:secret-scan`; no allowlist without full-history findings. The throwaway-PR check and any ruleset changes remain operator acts. |

---

## Not on the plan, and why

**Making the operator's own repos protected.** A plan or org decision, not code. [ADR 0007](.decisions/0007-on-an-unprotected-repository-the-pipeline-is-the-only-enforcement.md) covers what changes if it happens.

**Non-GitHub forges, a GitHub App transport, native Windows.** Out of scope per the design document.

---

## What the operator reads

Two files, and neither is the decision corpus.

- **[OPERATOR.md](OPERATOR.md)** — the manual. Everything needed to run this.
- **This file** — what is coming and in what order.

`.decisions/` is the operator's *write* surface. A record there is opened when they disagree with something or something surprises them, never as required reading. If OPERATOR.md needed the corpus to be legible, the corpus would be doing OPERATOR.md's job.

---

## What the operator does, once

Not code, so not on the numbered list. Two setup steps, both one-time:

- [ ] Write `~/.config/agent-pipeline/config.yml` listing your projects, so `board` sees more than the folder you are standing in. Shape is in [OPERATOR.md](OPERATOR.md).
- [ ] Turn on `trivialTier` in one project and watch what it classifies, before handing over a batch.
- [ ] Provision distinct role credentials and an appropriate execution boundary before managed work; see [managed runtime operations](docs/operations/managed-runtime.md).

Repositories can retain their own status labels through reviewed
`lifecycle.statusAliases` in `.agent-pipeline.yml` (#189). Readers resolve the
aliases and writers use them without changing transitions or the one-status-label
rule. `config validate` rejects ambiguous mappings (including case-insensitive
canonical-name and duplicate-key collisions) and aliases for pipeline-owned
states; `onboard inspect` and `repository doctor` report alias-aware present and
missing labels. Update a copied bootstrap manifest to match before creating
labels. This is opt-in; existing repositories without aliases are unchanged.
See [the operator setup](OPERATOR.md#keep-your-repositorys-status-labels).

Onboarding validates an existing adapter before preserving nonempty aliases.
An invalid alias-bearing adapter returns `CONFIG_INVALID`; correct its errors
before inspecting again. Without aliases (including an empty map), onboarding
retains its existing default proposal even for invalid adapters; diagnose those
separately with `config validate`.

## A note on pushing workflow files

The OAuth token `gh` holds lacks `workflow` scope, so an HTTPS push that touches
`.github/workflows/**` is rejected. SSH is not OAuth-scoped, so a `git@github.com:` remote pushes
them without any token change. That is the route this repository uses; granting the scope is
optional rather than required.

---

## Picking this up in a fresh session

Fresh worker sessions provide context and identity separation.
Whether they are cheaper depends on measured runtime usage, prompt caching, model pricing, and the workload; session length alone does not establish that result.

To resume cold, in a new session, with no history:

1. `cd` into this repository and read this file plus [OPERATOR.md](OPERATOR.md).
2. `agent-pipeline decide list` for the rules that bind the work.
3. If **Next** lists an item, read its issue and build only that.
4. Open one pull request for it. CI verifies it now.

**Feature gaps do not waive setup or safety gates.**
The engine can be installed without role credentials, but managed execution then stops rather than reusing the operator's identity.
Onboard the target adapter, configure the identities and external protections, and distinguish terminal work from parked lanes in the report.

**Push workflow files over SSH.** The OAuth token lacks `workflow` scope; SSH is not OAuth-scoped.

---

## How this file changes

Changes to operator-visible verbs, flags, labels, roles, skills, limits, or setup steps must update this file, [OPERATOR.md](OPERATOR.md), and [README.md](README.md) together. Builders make those updates; reviewers request changes when they are missing, including in the trivial tier. Required CI checks tracked Markdown link targets and operator/agent repository-path pointers with `pnpm docs:check`, failing closed on empty file inventories.

Full and local validation run `pnpm leaks:check` immediately after `docs:check`
to reject machine-local macOS, Linux and Windows home paths throughout the tracked
tree, including code fences. It reports file, line and shape, counts NUL-byte
binary skips, and fails closed on empty inventories or unreadable tracked files.
Windows drive letters require a non-letter boundary; scheme- or hostname-prefixed
macOS home paths retain their macOS classification.
Exceptions require an exact string, one file and a reason; only the launchd
placeholder in `docs/operations/managed-runtime.md` is initially exempt.
See [the scanner rules](scripts/README.md#machine-local-path-checks).

Reordering is a decision, and decisions get recorded. An item moves because something was learned, and the learning goes in `.decisions/` with the move — the way parallel dispatch landed behind epic assembly, and the way the board moved ahead of epic assembly in [ADR 0006](.decisions/0006-burst-correctness-ships-before-burst-throughput.md)'s amendment.

An item is finished when its issue closes. It moves to **Done** with a pointer to what recorded it.

An item also **arrives** here, not only moves. Range-scoped review was discovered as a prerequisite while starting epic assembly and was filed rather than folded into it, because epic assembly's own acceptance criteria assumed a child could be reviewed and that assumption was false. A dependency found mid-build belongs on the board, not in the session that found it.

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
| — | Decision corpus, two tiers, writes refused to agents | ADR 0001, 0002 |
| — | The rule that makes it accumulate: rule and record | ADR 0003 |
| — | Operator skills: `grilling`, `graduate`, `adr`, `handoff` | ADR 0004 |
| — | Renewable claims; a lapsed claim is a proven negative | ADR 0005 |
| — | `board`: cross-project readout, unreachable ≠ empty | ADR 0006 amendment |
| — | `orchestrator` shell: drives what it is handed, reports once | ADR 0006 amendment |
| — | Opt-in trivial tier, default-deny | ADR 0008 |
| — | Three entry points: README, OPERATOR, AGENTS | — |
| #3 | This repository verifies its own pull requests, green on PR #2 | roadmap item 1 |
| #4 | `repository doctor` reads what GitHub actually enforces | roadmap item 2, ADR 0007 amendment |
| #5 | `onboard` writes an `AGENTS.md` into the target repository | roadmap item 3 |

---

## Next, in this order

### 1. Range-scoped review: a verdict that binds a commit range

[#10](https://github.com/atilayyuri/agent-pipeline/issues/10)

**Found while starting epic assembly, and it blocks it.** Every review path is pull-request shaped: `reviewScope` takes a PR number, a verdict binds a PR head, evidence is written onto a PR. Epic assembly has children landing as commits with no pull request, so a child has nothing to be reviewed against.

Building epic assembly first would have meant either children keep opening pull requests — the exact cost it exists to remove — or children merging with no verdict, which breaks the rule everything else rests on.

A range-scoped verdict binds the **content** of the range rather than only a head, so a rebase that preserves content does not void it and a change to content does.

### 2. Epic assembly: one pull request per epic

[#6](https://github.com/atilayyuri/agent-pipeline/issues/6)

Today a broken-down epic produces one pull request per child. That means one CI run and one board write per child, most of them on work no gate has accepted yet, and nothing ever reviews the epic as a whole.

Children land as commits on one branch; the repair loop stays local and never leaves the machine.

### 3. Parallel lane dispatch

[#7](https://github.com/atilayyuri/agent-pipeline/issues/7)

The orchestrator drives one lane at a time. Concurrency is what makes handing over a batch fast rather than merely unattended.

**Deliberately after item 2**, because parallel dispatch over one-pull-request-per-child multiplies the cost that item 4 removes.

### 4. Scheduled sweep for abandoned work

[#8](https://github.com/atilayyuri/agent-pipeline/issues/8)

`board --claims` can already find a lapsed claim, but only when someone asks. Nothing notices on its own, so an abandoned lane sits until a person happens to look.

**Blocked on a token scope.** It needs a scheduled GitHub Actions workflow, and the token in use lacks `workflow`, so the file cannot be pushed. Same blocker as the CI workflow on [#3](https://github.com/atilayyuri/agent-pipeline/issues/3): `gh auth refresh -h github.com -s workflow` clears both.

### 5. Shorter prompts for a trivial review

[#9](https://github.com/atilayyuri/agent-pipeline/issues/9)

The trivial tier reduces how many reviews run. It does not yet reduce what each one reads. Explicitly out of scope in [ADR 0008](.decisions/0008-a-small-low-risk-diff-is-reviewed-under-one-namespace-never-none.md) and tracked here.

---

## Not on the plan, and why

**Making the operator's own repos protected.** A plan or org decision, not code. [ADR 0007](.decisions/0007-on-an-unprotected-repository-the-pipeline-is-the-only-enforcement.md) covers what changes if it happens.

**A governance gate** that judges whether a diff contradicts a standing decision. Worth having eventually; pointless while the corpus is eight records that one person wrote and remembers.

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

## A note on pushing workflow files

The OAuth token `gh` holds lacks `workflow` scope, so an HTTPS push that touches
`.github/workflows/**` is rejected. SSH is not OAuth-scoped, so a `git@github.com:` remote pushes
them without any token change. That is the route this repository uses; granting the scope is
optional rather than required.

---

## Picking this up in a fresh session

Long sessions are the expensive part. Cost is dominated by the context resident in a session, not
by the size of the task, so a new session per item is cheaper than one session that does several.

To resume cold, in a new session, with no history:

1. `cd` into this repository and read this file plus [OPERATOR.md](OPERATOR.md).
2. `agent-pipeline decide list` for the rules that bind the work.
3. Pick the top item under **Next**, read its issue, and build only that.
4. Open one pull request for it. CI verifies it now.

**Nothing here is a blocker.** The pipeline works today: onboard a project, file work, hand it over
with `orchestrate`, watch the board. Every remaining item is an improvement, and two of them only
pay off at a volume that is not here yet.

**Push workflow files over SSH.** The OAuth token lacks `workflow` scope; SSH is not OAuth-scoped.

---

## How this file changes

Reordering is a decision, and decisions get recorded. An item moves because something was learned, and the learning goes in `.decisions/` with the move — the way parallel dispatch landed behind epic assembly, and the way the board moved ahead of epic assembly in [ADR 0006](.decisions/0006-burst-correctness-ships-before-burst-throughput.md)'s amendment.

An item is finished when its issue closes. It moves to **Done** with a pointer to what recorded it.

An item also **arrives** here, not only moves. Range-scoped review was discovered as a prerequisite while starting epic assembly and was filed rather than folded into it, because epic assembly's own acceptance criteria assumed a child could be reviewed and that assumption was false. A dependency found mid-build belongs on the board, not in the session that found it.

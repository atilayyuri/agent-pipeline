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
| - | CLI supervisor replaces the prompt-driven orchestrator shell | ADR 0010 |
| — | Opt-in trivial tier, default-deny | ADR 0008 |
| — | Three entry points: README, OPERATOR, AGENTS | — |
| #3 | This repository verifies its own pull requests, green on PR #2 | roadmap item 1 |
| #4 | `repository doctor` reads what GitHub actually enforces | roadmap item 2, ADR 0007 amendment |
| #5 | `onboard` writes an `AGENTS.md` into the target repository | roadmap item 3 |
| #7 | Bounded parallel independent lanes, fresh Claude/Copilot workers, scoped credentials | ADR 0010 |
| #9 | Only the selected review rubric is loaded; issue contract and deviations remain visible | ADR 0009 implementation correction |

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

### 3. Scheduled sweep for abandoned work

[#8](https://github.com/atilayyuri/agent-pipeline/issues/8)

`board --claims` can already find a lapsed claim, but only when someone asks. Nothing notices on its own, so an abandoned lane sits until a person happens to look.

`operate inspect` and explicit `operate recover` cover local managed-lane inspection and guarded recovery.
They do not complete this issue's scheduled cross-project sweep, aged-park reporting, or durable announcement deduplication.
No background service or schedule is installed implicitly.

Bounded parallel dispatch moved ahead of assembly through the operator ruling in [ADR 0010](.decisions/0010-deterministic-supervisors-and-isolated-role-workers.md).
Independent lanes still pay one PR and associated CI work each; this does not claim the savings of epic assembly.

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
- [ ] Provision distinct role credentials and an appropriate execution boundary before managed work; see [managed runtime operations](docs/operations/managed-runtime.md).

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
3. Pick the top item under **Next**, read its issue, and build only that.
4. Open one pull request for it. CI verifies it now.

**Feature gaps do not waive setup or safety gates.**
The engine can be installed without role credentials, but managed execution then stops rather than reusing the operator's identity.
Onboard the target adapter, configure the identities and external protections, and distinguish terminal work from parked lanes in the report.

**Push workflow files over SSH.** The OAuth token lacks `workflow` scope; SSH is not OAuth-scoped.

---

## How this file changes

Reordering is a decision, and decisions get recorded. An item moves because something was learned, and the learning goes in `.decisions/` with the move — the way parallel dispatch landed behind epic assembly, and the way the board moved ahead of epic assembly in [ADR 0006](.decisions/0006-burst-correctness-ships-before-burst-throughput.md)'s amendment.

An item is finished when its issue closes. It moves to **Done** with a pointer to what recorded it.

An item also **arrives** here, not only moves. Range-scoped review was discovered as a prerequisite while starting epic assembly and was filed rather than folded into it, because epic assembly's own acceptance criteria assumed a child could be reviewed and that assumption was false. A dependency found mid-build belongs on the board, not in the session that found it.

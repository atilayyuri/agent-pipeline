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

---

## Next, in this order

### 1. CI for this repository

[#3](https://github.com/atilayyuri/agent-pipeline/issues/3)

Nothing on GitHub verifies a change to the pipeline. Every workflow in `.github/workflows` is a `reusable-*` definition meant to be *called* by a target repository, so a pull request here is checked only by whatever its author ran locally.

**This is first because everything else depends on the pipeline being correct.** A bad change here degrades every project that installs it, and right now nothing would catch it.

Runs `prettier`, `eslint`, `tsc`, the test suite, the build, the plugin validator, and the bash-policy tests on every pull request.

### 2. `repository doctor` reads what GitHub actually enforces

[#4](https://github.com/atilayyuri/agent-pipeline/issues/4)

Branch protection, required checks, merge queue, CODEOWNERS. Reported with the three-state discipline the rest of the corpus uses: present, provably absent, or unreadable.

Owed by [ADR 0007](.decisions/0007-on-an-unprotected-repository-the-pipeline-is-the-only-enforcement.md)'s amendment. Until it exists, the documentation has to tell the operator to go and check the repository settings by hand, which is an honesty patch over a missing read.

### 3. `onboard` writes an `AGENTS.md` into the target repository

[#5](https://github.com/atilayyuri/agent-pipeline/issues/5)

`AGENTS.md` currently exists only here. An agent working inside a target project has no local statement of the rules, so it either infers them or does without.

Small, and it is what makes the pipeline coherent across many projects rather than only in its own.

### 4. Epic assembly: one pull request per epic

[#6](https://github.com/atilayyuri/agent-pipeline/issues/6)

Today a broken-down epic produces one pull request per child. That means one CI run and one board write per child, most of them on work no gate has accepted yet, and nothing ever reviews the epic as a whole.

Children land as commits on one branch; the repair loop stays local and never leaves the machine.

### 5. Parallel lane dispatch

[#7](https://github.com/atilayyuri/agent-pipeline/issues/7)

The orchestrator drives one lane at a time. Concurrency is what makes handing over a batch fast rather than merely unattended.

**Deliberately after 4**, because parallel dispatch over one-pull-request-per-child multiplies the cost that item 4 removes.

### 6. Scheduled sweep for abandoned work

[#8](https://github.com/atilayyuri/agent-pipeline/issues/8)

`board --claims` can already find a lapsed claim, but only when someone asks. Nothing notices on its own, so an abandoned lane sits until a person happens to look.

### 7. Shorter prompts for a trivial review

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

---

## How this file changes

Reordering is a decision, and decisions get recorded. An item moves because something was learned, and the learning goes in `.decisions/` with the move — the way item 5 landed behind item 4, and the way the board moved ahead of epic assembly in [ADR 0006](.decisions/0006-burst-correctness-ships-before-burst-throughput.md)'s amendment.

An item is finished when its issue closes. It moves to **Done** with a pointer to what recorded it.

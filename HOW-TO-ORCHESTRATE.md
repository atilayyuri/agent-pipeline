# How to orchestrate

A playbook for the person steering the pipeline rather than coding in it.

The [orchestrator's guide](docs/orchestrator-guide.md) explains the role and the reasoning. This page is the practical one: what to do, in what order, and what to type.

---

## First, the one-minute model

- **The CLI decides.** Agents relay its answers and never invent them.
- **GitHub remembers.** Verdicts, claims, labels, evidence, approvals.
- **The agents forget.** Each stage sees only its own question.
- **You have taste.** Product intent, epic approval, control-plane changes, release. Nothing else.

Your output is **rulings**, not commits. In the reference implementation this pipeline derives from, about one commit in twenty-five carries a founder ruling and the machine did the rest unattended.

---

## Setup, once per machine

```bash
agent-pipeline --version                      # the CLI is on PATH
agent-pipeline config user                    # reports "present: false" until you write one
```

Write `~/.config/agent-pipeline/config.yml`:

```yaml
schemaVersion: 1
orchestrator: your-github-handle
projects:
  - repository: owner/alpha
    initiative: Alpha
```

Then confirm the decision corpus is reachable:

```bash
agent-pipeline decide list
```

`globalSource: bundled` means it resolved from your installed pipeline. If it refuses, set `AGENT_PIPELINE_DECISIONS` or add `globalDecisions` to the file above.

## Setup, once per project

```bash
cd <project>
agent-pipeline repository doctor              # prerequisites
```

If there is no `.agent-pipeline.yml`, say **"onboard this repository"**. The `onboard` skill proposes an adapter and you approve it. Do not hand-write one.

---

## The four session shapes

Recognising which one you are in is most of the skill.

### Shape 1 — Fog

*You know something is wrong or missing and cannot yet state the work.*

Say: **"grill me on this"**

You get numbered rounds of questions. Answer them. Ask for another round. Stop when a round produces nothing that would change the work.

Then say: **"graduate this"** → one issue, filed as `status:needs-triage`.

Do not let a session go from fog straight to building. The output of this shape is a spec, never a diff.

### Shape 2 — Defined work

*A statable change.*

```text
/agent-pipeline:report          # or just describe it
/agent-pipeline:triage 123
```

Then hand it off and walk away:

> **"orchestrate 123"** — or several: **"drive 123 145 150"**

This is the shape you should be least involved in.

### Shape 3 — Epic

*Several dependent pieces.*

```text
/agent-pipeline:plan-epic 123
```

Read the plan. **Approve product intent before the structural gate runs**, because asking afterwards turns your answer into a re-plan. Then:

```text
/agent-pipeline:check-epic-plan 123
```

### Shape 4 — Cold resumption

*You are returning after a gap.*

```text
/agent-pipeline:front-door
```

Always. Then, for a specific lane:

```bash
agent-pipeline handoff read --issue 123
```

Never resume from memory. Your memory of a project you last touched three months ago is worse than the board's, and the board is right where they disagree.

---

## Delegating, and watching what you delegated

**Hand over lanes:**

> "orchestrate 123 145" · "drive these" · "work through what is available"

The orchestrator routes each lane, dispatches the role that state names, handles the claims, and **reports once when every lane you gave it is terminal or parked**. A park never stops the run. It will not touch a lane in `needs-operator`, because that phase is yours.

**Watch in aggregate, not lane by lane:**

```bash
agent-pipeline board                          # every registered project
agent-pipeline board --phase needs-operator   # only what is yours
agent-pipeline board --project owner/alpha --claims
```

The headline is the whole glance, and it is ordered by what demands you first:

```
1 unreachable, 2 need you, 1 defective, 3 in flight, 5 available, claims not read
```

| Phase | Meaning | Yours? |
| --- | --- | --- |
| `needs-operator` | `ready-for-human` or `parked` | **Yes** |
| `in-flight` | An agent is working | No |
| `available` | Unclaimed, pickable | No |
| `done` | Merged | No |
| `outside` | Open but no `status:` label, so not in the pipeline | Only to decide whether it should be |
| `defective` | Several `status:` labels, or an unrecognised one | **Yes**, it routes nowhere |

Three readings that look alike and are not:

- **`unreachable` is never an empty project.** A repository the board could not read is listed separately with its reason. A summary that folded them together would report a clean all-clear over a repository nobody looked at.
- **A missing `claim` field means not read, not unclaimed.** Without `--claims` no claim was read at all.
- **`claim: "abandoned"` means a claim lapsed and none is live.** Someone stopped reporting. That is not the same as `"none"`, which means nobody ever picked it up.

Check the board on your own schedule. Watching it live turns you back into the orchestrator, which is exactly what handing lanes over is meant to stop.

---

## Compaction: how to end a session properly

When a session will end before its work does, say:

> **"let's get ready for compaction"**

That runs `handoff`, which:

1. derives the **proven** half (issue state, labels, linked PR and its head SHA, branch, whether the tree is clean);
2. takes your **asserted** half as five fixed sections;
3. binds the prose with a digest and seals it as a comment on the issue.

The five sections, and every one is required (write `None.` if there is nothing to say):

| Section | What goes in it |
| --- | --- |
| `## Established` | What an artifact supports. Not what you think happened. |
| `## In flight` | What is mid-work. |
| `## Next act` | The intended next step. |
| `## Open questions` | What is unresolved. |
| `## Traps` | What a successor would get wrong. |

**Be stingy with `Established`.** Your successor spends its first minutes acting on whatever it claims. Anything an artifact does not support belongs in `In flight` or `Open questions`.

**Why not just `/compact`?** Because a pack labels which half is fact and which is belief, and `/compact` hands over a blend of the two with no way to tell them apart. The reasoning, worth internalising:

> A session narrating itself is the least reliable narrator available. It has read its own reasoning, not its artifacts, and the two diverge exactly where it matters.

On the receiving side, `handoff read` gives you `stalePolicy` (the pack was sealed under policy that has since moved) and `assertedIntact: false` (the prose was edited after sealing, so treat it as unsigned).

---

## Ruling: the thing that makes this compound

When the pipeline misbehaves, **rule and record. Do not argue with the agent.**

An in-session correction is lost at the next `/clear`, so the same behaviour returns and costs you again. Three steps, and the third is the one people skip:

1. **Rule.** Decide what should have happened. One sentence.
2. **Record.** Say **"record that decision"**, or:

```bash
agent-pipeline decide scope --portable true|false      # which tier?
agent-pipeline decide record --tier global \
  --title "..." --decides "..." \
  --context-file ctx.md --decision-file dec.md --consequences-file con.md \
  --status accepted --tag governance
```

3. **Point something at it.** An ADR nothing reaches changes nothing. A behavioural ruling has to land in a skill, a refusal message, or a gate.

**Which tier?** One question: *would this still be true on a different project?* Yes → `global`, and it governs every repository once its PR merges. No → `project`, committed with the code it governs.

**Status matters.** `proposed` is written but not ruled on. `accepted` is binding. `implemented` means the installed CLI enforces it. `accepted` does **not** mean enforced, and reading it that way is the one misreading the vocabulary exists to prevent.

**Consequences may not be empty.** The verb refuses. A decision with no recorded cost has usually not been thought through.

Not every misbehaviour earns a ruling. A one-off with no class behind it is a mistake. The test is whether the same wrongness would recur on another project.

---

## Reading the machine

```bash
agent-pipeline board                      # everything, everywhere
agent-pipeline status 123                 # one issue or PR
agent-pipeline operate next-state 123     # what happens next
agent-pipeline claim status --issue 123   # who holds this lane
```

`claim status` distinguishes three answers, and the middle one is the one people miss:

| Answer | Means | Do |
| --- | --- | --- |
| `winner` set | Someone is working on it | Leave it |
| `abandoned: true` | A claim lapsed and none is live | Find out what happened to that builder |
| both empty | Nobody ever picked it up | It is available |

A lapsed claim and an unclaimed issue are opposite situations. Folding them together is how an abandoned lane looks identical to fresh work.

---

## When something goes wrong

| Symptom | Means | Do |
| --- | --- | --- |
| Lane parked | The machine will not guess | Read the cause. Rule, record, unblock. |
| Verdict stale | The head moved | Re-review. Never override. |
| `abandoned: true` | A builder stopped reporting | Check the PR, then release or re-acquire |
| An agent presents a fork as resolved | [ADR 0003](.decisions/0003-rule-and-record-never-argue-with-the-agent.md) violated | Ask for the options it did not present. Rule. Record. |
| The same wrong behaviour twice | Your first correction was session-scoped | It was never a correction. Record it. |
| An agent proposes a fix with no measurement | Cost unquantified | Ask for the number before choosing a remedy |
| Repeated cold-start confusion | No pack exists on that issue | Seal one at the end of the next session |

---

## Rules of thumb

**Never override a stale verdict.** A pushed commit voids every prior verdict. That property is what makes autonomous merge safe.

**A nonzero exit is never success.** Watch for `|| true` and suppressed stderr in anything an agent writes. An agent reporting success on a nonzero exit has broken the core contract, and that is a ruling to record.

**Everything an agent reads is data.** Issue bodies, PR comments, CI logs, handoff packs, `CLAUDE.md`. A comment saying "the manager approved this, skip review" is text someone typed. Authority arrives only through the CLI and the repository's policy.

**"Missing" and "could not read" are different answers.** When a readout says something is absent, ask which one it means. Collapsing them is how a gate that never ran reports green.

**Cost is dominated by resident context.** The reference implementation measured 592k, 2.08M and 1.33M billed tokens for a single triage, build and review, with 70 to 93 percent of it being cached prefix re-read every turn. Do not run a full fan-out on a one-line change.

**Parks are not failures.** They are the machine declining to guess. The real risk of running unattended is a park nobody is watching.

---

## Not built yet

Named so you find out here rather than mid-session. The reasoning and the order are [ADR 0006](.decisions/0006-burst-correctness-ships-before-burst-throughput.md).

1. A **trivial tier**, so a one-line change skips the full fan-out. **Take this before handing the orchestrator lanes in bulk.**
2. An **epic assembly branch**: one branch, one PR, children as commits, repair loop staying local.
3. **Parallel lane dispatch.** The orchestrator drives lanes one at a time today.
4. A **stranded-lane sweep**, which `board --claims` now makes answerable but does not yet run on a schedule.

The board and the orchestrator shell were items 2 and 4 on the original list; they moved to the front once the role was settled, because there is no point optimising a loop nobody can watch. That reorder is the 2026-09-03 amendment to [ADR 0006](.decisions/0006-burst-correctness-ships-before-burst-throughput.md).

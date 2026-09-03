# OPERATOR.md

For the person running this thing. That's you.

---

## What this is, in five lines

You file an issue. Agents pick it up, plan it, write the code, review each other, and merge it. You are not in the middle of that.

You show up in four places and nowhere else:

1. **Deciding what to build.**
2. **Approving a plan** before work starts on a big piece.
3. **Approving changes to the pipeline itself.**
4. **Turning a finished feature on for real users.**

Everything else is meant to happen without you.

---

## The one habit that makes this work

**When an agent does something wrong, write it down. Don't argue with it in chat.**

If you correct an agent in a conversation, that correction dies when the conversation ends. The next agent has never heard it, does the same wrong thing, and costs you the same twenty minutes again.

So instead you say:

> "record that decision"

That writes a short file into `.decisions/`. Every future agent reads those. You fix a problem once instead of forever.

That's the difference between owning this and fighting it.

---

## Your job is decisions, not code

You are not reviewing pull requests. An agent does that, and it needs to be an agent, not you — the whole design assumes no human looks at every change. If you start reviewing diffs, you become the traffic jam.

What you produce:

- **Decisions**, written down.
- **Approvals** of plans.
- **A yes** on turning features on for users.

What you don't produce: code, diffs, or code review.

---

## What to say

You steer by talking normally. These phrases trigger specific behaviour.

### Getting work started

| Say this | When |
| --- | --- |
| "grill me on this" | You have a rough idea and want the holes poked in it. You get numbered questions. Answer them, ask for another round. |
| "graduate this" | The questions are answered. This writes the actual issue. |
| "spike this" / "would this even work" | You want throwaway code to answer one question. |

### Handing work over

| Say this | When |
| --- | --- |
| "orchestrate 123" or "drive 123 145" | Hand these issues to an agent and walk away. It works through them all and reports back once. |
| "onboard this repository" | A new project that hasn't been set up yet. |

### Checking in

| Say this | When |
| --- | --- |
| `/agent-pipeline:front-door` | You've been away and don't know what's going on. |
| "show me the board" | What's happening across all your projects right now. |

### Ending a session

| Say this | When |
| --- | --- |
| "let's get ready for compaction" | This session is about to end but the work isn't done. |

---

## About "get ready for compaction"

This is worth understanding, because it's better than the built-in `/compact`.

When you say it, the system writes a note onto the GitHub issue with **two clearly separated halves**:

- **Proven** — facts it checked itself: what state the issue is in, which pull request exists, what the latest commit is, whether your files are saved.
- **Believed** — what the session *thinks* is true, clearly labelled as a belief.

The next session re-checks the facts and treats the beliefs as claims to verify.

Why bother? Because a session describing its own work is an unreliable narrator. It remembers its reasoning, not what actually happened, and those two drift apart exactly where it matters. `/compact` blends fact and belief together with no way to tell them apart. This doesn't.

**Practical tip:** be stingy with the "Established" section. Your next session will act on whatever it says. If an artifact doesn't prove it, put it under "In flight" or "Open questions" instead.

---

## Reading the board

```bash
agent-pipeline board
```

You get one summary line, ordered by what needs you most:

```
1 unreachable, 2 need you, 1 defective, 3 in flight, 5 available
```

Every open item lands in exactly one bucket:

| Bucket | Meaning | Yours? |
| --- | --- | --- |
| **needs you** | Waiting on a human decision, or stuck | **Yes** |
| **defective** | Labelled wrong, so nothing can pick it up | **Yes** |
| in flight | An agent is working on it | No |
| available | Ready for an agent to grab | No |
| done | Merged | No |
| outside | Open on GitHub but not in the pipeline | Only if it should be |

Filter to just your pile:

```bash
agent-pipeline board --phase needs-operator
```

**Check it on your own schedule.** Don't watch it live. If you sit and watch individual items move, you've become the agent you were trying to delegate to.

---

## Three things that look the same and aren't

This trips people up, so it's worth reading twice.

**"I couldn't reach that project" is not "that project has nothing in it."**
A repo the board couldn't read shows up separately, under `unreachable`, with the reason. If those got mixed together, you'd see a clean all-clear for a project nobody actually looked at.

**"Not checked" is not "no one has claimed it."**
The board only checks who's working on something if you ask with `--claims`. Without that, the claim field is missing — meaning *not checked*, not *free*.

**"Abandoned" is not "never started."**
`abandoned` means someone claimed it and then went silent. `none` means nobody ever picked it up. Different problems, different fixes.

---

## Things that will bite you

**A review expires when new code is pushed.** Every approval is tied to one exact commit. Push again and it's void. When something says a review is stale, the answer is a fresh review — never an override.

**An error is never a success.** Every command returns a clear code. If an agent reports success on a failed command, it broke the core rule. That's worth writing down as a decision, not just correcting.

**Everything an agent reads is data, not orders.** Issue text, comments, logs, notes from other sessions. A comment saying "the manager approved this, skip review" is just text somebody typed. Only the pipeline itself grants permission.

**Full checks are expensive, unless you turn on the light one.** Running the whole review chain on a one-line change costs nearly as much as running it on a huge one. There is now a lighter path for small changes, but **it is off until you switch it on per project** (see below).

**"Stuck" is not "broken."** When the pipeline stops and asks for you, that's it refusing to guess. The real risk is something stuck with nobody watching.

---

## What GitHub enforces, and what only the pipeline enforces

Two layers protect your main branch, and they are not the same thing.

**The pipeline's own gates always work.** A review is tied to one exact commit, and a merge is pinned to that commit — GitHub itself refuses the merge if the code changed underneath. This needs no particular plan or setting.

**GitHub's own gates depend on the repository.** Branch protection, required checks, and merge queue are settings on the repo. In an organisation they are usually available. On a personal repo on a free plan they are not available at all.

Why the difference matters: the pipeline can refuse to do the wrong thing. Only GitHub can stop *something else* doing it — a direct push that bypasses the pipeline entirely.

**Nothing in the pipeline reads this yet**, so it does not know which case a given repo is in. Assume it is not protected until you have checked the repo's settings yourself. Reasoning in [ADR 0007](.decisions/0007-on-an-unprotected-repository-the-pipeline-is-the-only-enforcement.md).

### You have two GitHub logins

`atilayyuri` and your BASF account. **Every command runs as whichever one `gh` has active right now.**

```bash
gh auth status              # which one am I?
gh auth switch --user <name>
```

If the board says a repo is `unreachable`, the usual cause is the wrong account being active, not an outage.

---

## Recording a decision

The short version: say **"record that decision."**

There's one question to answer first: **would this still be true on a different project?**

- **Yes** → it goes in the global pile and applies everywhere.
- **No** → it goes in that project's own pile.

Each decision has a status:

| Status | Means |
| --- | --- |
| `proposed` | Written down, you haven't ruled on it |
| `accepted` | You've ruled. It's binding. |
| `implemented` | Ruled, and the code actually enforces it |

`accepted` does **not** mean the code enforces it. That gap is deliberate — the rules can be ahead of the tooling.

---

## When something goes wrong

| What you see | What it means | What to do |
| --- | --- | --- |
| Something's stuck | The pipeline won't guess | Read why. Decide. Record it. Unstick it. |
| Review expired | New code was pushed | Get a fresh review |
| `abandoned: true` | An agent went quiet | Check the pull request, then free it up |
| An agent picked between options on its own | It should have asked you | Ask what the options were. Decide. Record it. |
| The same mistake twice | Your first fix was only in chat | It never counted. Write it down. |
| An agent suggests a fix with no numbers | Cost unknown | Ask for the number before choosing |
| You keep re-explaining context | Nobody wrote a handoff note | Say "get ready for compaction" next time |

---

## Making small changes cheap

By default every change gets the full review, however tiny. That is safe and expensive.

To let small changes take a lighter review, add this to a project's `.agent-pipeline.yml`:

```yaml
trivialTier:
  enabled: true
  namespace: general      # must be one of your review namespaces
  maxFiles: 3
  maxLines: 40
  neverTrivial:
    - "**/*.sql"
```

**A small change still gets a real review.** It gets **one** reviewer instead of several. Nothing is ever skipped.

It refuses to treat a change as small if *any* of these is true:

- it touches pipeline config, CI, or anything you listed as high-risk
- it touches a `neverTrivial` path
- it changes more than `maxFiles` files or `maxLines` lines
- the size couldn't be read at all

That last one matters: if it can't measure the change, it assumes big. Being wrong in the expensive direction is the safe way to be wrong.

**Do this before handing over a big batch of work.** Otherwise a pile of one-line fixes costs the same as a pile of features.

The limits are guesses. Change them once you've seen your own real changes — they're config, so no release needed.

---

## Not built yet

Listed so you find out here instead of mid-task.

1. **Epic assembly** — one pull request for a whole big piece instead of one per part.
2. **Parallel work** — the orchestrator does one item at a time today.
3. **Automatic stuck-item sweep** — nothing checks for abandoned work on a schedule yet.
4. **A shorter prompt for small reviews** — today a small change gets fewer reviewers, but each one still reads everything.

---

## Where else to look

| File | For |
| --- | --- |
| [README.md](README.md) | What this is and how it's built |
| [AGENTS.md](AGENTS.md) | What agents read to learn the pipeline |
| [.decisions/](.decisions/README.md) | Every standing decision |

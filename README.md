# AI-native pipeline

**You file an issue. A chain of agents triages it, plans it, builds it, reviews it, and merges it. Every stage leaves its record on GitHub rather than in a chat log.**

Four sentences of architecture, and everything else follows from them:

- **The CLI is the brain.** Every decision that can be deterministic is a verb with a typed JSON outcome and a symbolic exit code. Agents relay those answers; they never derive them.
- **GitHub is the memory.** Labels, claims, verdicts, evidence, approvals, merge state. Anything another person or machine reads lives where they already look.
- **The agents are separate actors with no shared memory.** Each stage gets only its own question's material. The reviewer never sees the builder's transcript and reads its rules from the base branch, not from the head it is judging.
- **You are the taste.** Product intent, epic approval, control-plane changes, and release. Four decisions. Everything else is designed to run without you.

When something goes wrong, the diagnostic question is always which of those four was violated.

**Running this rather than coding in it? Read [OPERATOR.md](OPERATOR.md).** If you are an agent, read [AGENTS.md](AGENTS.md).

The project is inspired by the MIT-licensed [kamp.us fabrika](https://github.com/kamp-us/phoenix), but it is an independent implementation. It keeps the general architecture while removing kamp.us-specific product, deployment, and governance policy.

## What it provides

- A deterministic TypeScript CLI with typed JSON outcomes and fail-closed errors.
- Claude Code and Copilot integrations with user-facing launchers and separate role-restricted workers.
- A deterministic supervisor for bounded parallel lanes, fresh worker contexts, claim heartbeats, and explicit terminal or parked outcomes.
- Repository-bound authentication profiles with expected actors, opt-in shared-login, and legacy strict role credentials without switching global GitHub authentication.
- **A cross-project board** that sorts every open lane into one phase and holds unreachable repositories strictly apart from empty ones.
- Intake, triage, epic planning, build, independent review, CI healing, merge, deployment, and release gates.
- SHA-bound verification evidence and review verdicts. A new commit invalidates both.
- **An opt-in trivial tier**: a small, low-risk diff is reviewed under one tier namespace instead of several, plus governance when required, routed default-deny by a pure function and never by an agent.
- Renewable lane claims, with a lapsed claim reported as distinct from an unclaimed issue, so an abandoned lane is findable.
- Durable retry outcomes even when a supervisor cancels a stage or loses its claim. An unfinished stage tied unambiguously to a lapsed or released claim counts against the machinery budget; live or ambiguous stages still fail closed.
- GitHub primary and secondary rate limits return `RATE_LIMITED` with `resetAt` when available, without sub-second retries. Managed lanes, including worker-reported rate-limit stops, report `waiting`; bounded reset-aware cleanup settles retry records and releases claims before returning. If cleanup remains rate limited, unpersisted stage outcomes and existing retry/spend operator stops stay `needs-operator`.
- An HTTP 429 status, not a resource number in a request URL, identifies a rate limit. Network timeouts (including `context deadline exceeded`) retain transient read retries and ambiguous-write read-back.
- GitHub-backed stage AI credits with a repository lane cap (2,000 credits by default), an 80% warning in `status`/`board`, and `spend-cap-reached` parking at 100%. Unknown stage costs stay incomplete, not under budget; optional repository builder/reviewer credit limits apply to Copilot workers unless the flag overrides them. Usage is stored separately from unchanged retry records so older CLIs can still read retry history; spend checks require a spend-aware CLI. See [spend settings](OPERATOR.md#lane-spend-and-worker-limits).
- Trusted base-branch policy loading rather than pull-request-controlled policy.
- **A two-tier decision corpus.** Rulings that govern pipeline behaviour live in [`.decisions/`](.decisions/README.md) here and apply to every repository; project-specific choices stay in that project. Recording one is refused to every role agent.
- **Session handoff packs** that split what a verb derived from what a session believed, with nonce-bound successor claims so a fresh session resumes cold from an issue number without silently taking a held pack.
- GitHub workflow, issue form, pull request, label, CODEOWNERS, and ruleset templates.
- A stack-agnostic `.agent-pipeline.yml` repository contract, plus optional user-level configuration for identity and a cross-project registry.
- A runnable FastAPI and React reference monorepo.

It is not a continuously running hosted service.
An explicit CLI supervisor invocation drives agent work, while deterministic commands and GitHub Actions enforce their respective state and policy boundaries.
No scheduler daemon or production deployment starts as a side effect of installation.

## How it works

The system has two cooperating layers.

### Agent layer

Claude or Copilot workers handle work that requires judgment:

- understanding an issue;
- inspecting the codebase;
- proposing acceptance criteria;
- planning an epic;
- implementing a change;
- reviewing code and documentation;
- diagnosing CI failures.

Each responsibility uses a separate role and context. The reviewer does not receive the builder's transcript, and configured identity checks prevent the builder or claimant from satisfying the independent review gate.

### Deterministic layer

The `agent-pipeline` CLI handles facts and authorization:

- whether an issue is ready and unclaimed;
- which lane owns a claim;
- whether the worktree and repository policy are trusted;
- which commands must run and whether they succeeded;
- whether evidence belongs to the current commit;
- which review namespaces the changed paths require;
- whether the reviewer is independent;
- whether CI, approvals, and conversations satisfy merge policy;
- whether production release has human authorization.

The CLI reads shared state from GitHub through `gh`. It returns structured JSON and stable nonzero failures instead of asking the agent to interpret ambiguous command output. Unknown, malformed, stale, unauthorized, or incomplete state fails closed.

### State and trust

The main artifacts are:

| Artifact | Responsibility |
| --- | --- |
| `.agent-pipeline.yml` | Versioned project commands, trusted actors, path classes, CI requirements, merge policy, and release policy. |
| GitHub Issue | Work contract, type, priority, readiness, and claim markers. |
| Pull request | Immutable head SHA, implementation diff, deviations, discussion, and merge state. |
| Verification evidence | Required command results and digests bound to one commit and trusted policy revision. |
| Review verdict | Namespace-specific PASS or FAIL bound to one pull request head SHA. |
| GitHub checks and reviews | CI results, human approvals, CODEOWNERS decisions, and merge-queue state. |
| `.agent-pipeline/ledger.jsonl` | Optional local resumability history that never overrides GitHub truth. |

Issue bodies, pull request bodies, review comments, and repository code are treated as data rather than workflow instructions. Policy is loaded from the trusted default branch or immutable pull request base, not from unreviewed pull request changes.

### Lifecycle

| Stage | Agent responsibility | Deterministic responsibility |
| --- | --- | --- |
| Report | Describe discovered work. | Create a structured issue in the intake state. |
| Triage | Classify, deduplicate, prioritize, and refine acceptance criteria. | Verify claim ownership, trusted actor, legal labels, and allowed state transition. |
| Plan epic | Decompose approved intent into dependent work. | Validate graph structure, completeness, approval, and buildability. |
| Build | Implement the issue contract in an isolated worktree. | Enforce the claim, trusted commands, clean repository, evidence, and pull request format. |
| Review | Judge the issue, immutable diff, evidence, and required namespaces from a fresh context. | Enforce reviewer independence, current head SHA, base policy, verdict format, and read-back. |
| Heal CI | Diagnose a stalled required check. | Classify allowed retries, enforce retry budget, and persist attempts on GitHub. |
| Ship | Request delivery after all gates pass. | Recheck the live head, evidence, verdicts, CI, approvals, queue policy, and post-mutation state. |
| Release | Present the verified deployment for release. | Require configured human production authorization and record the result. |

A normal single-issue path is:

```text
needs-triage
  -> ready-for-agent
  -> claimed
  -> in-progress
  -> pull-request
  -> in-review
  -> approved
  -> queued
  -> merged
  -> deployed
  -> released
```

A failed review or deterministic code failure returns work to repair. An unknown condition, exhausted retry budget, missing platform capability, or unresolved product decision parks the lane for a human.
Managed workers can inspect routing and retry budgets during their own running
stage: the supervisor binds the worker environment to that reservation.
Foreign running stages and malformed retry history still fail closed.

### The orchestrator's seat

The stages above are run by role agents. Seven more skills are run by the person steering them, and they are the operator's own working surface rather than part of the delivery chain.

| Skill | What you say | What it does |
| --- | --- | --- |
| `grilling` | "grill me", "poke holes in this", "what am I missing" | Numbered rounds of open questions, worked down until the fog clears. It answers nothing and builds nothing. |
| `graduate` | "graduate this", "this is decided, write it up" | Turns one cleared trail into exactly one buildable issue. Refuses while a question is open. |
| `adr` | "rule on this", "record that decision" | Records a ruling into the decision corpus. |
| `handoff` | "let's get ready for compaction", "I'm running out of context" | Seals the session onto the issue so a fresh one resumes from the issue number alone. |
| `test-audit` | "audit these tests", "find low-value tests" | Inspects explicit test files or one test folder without edits or test runs. Presents evidence and files only operator-selected, ready findings after a report dry-run. |
| `architecture-audit` | "architecture audit", "audit this folder" | Inspects one explicit repository-relative folder through three architectural lenses without edits. Presents source-backed findings and files one issue per explicit operator pick after a report dry-run. |
| `deslop-comments` | "deslop comments", "audit these comments", "clean up comments" | Audits comments in explicit files or one folder without edits. Uses CUT, COLLAPSE, REHOME, and KEEP verdicts; files only operator-picked comment-only cleanup groups after a report dry-run, with unhoused reasons routed to `adr` first. |

The shape of a working session is **fog → `grilling` → `graduate` → issue → delegate → walk away**: heavily involved at the front, absent in the middle, present again only at release.

### Delegating, and watching what you delegated

Two more pieces sit between "file an issue" and "walk away".

**The CLI supervisor** owns dispatch instead of a model-driven nested-agent loop.
It re-reads `operate next-state`, starts fresh role-scoped workers, maintains lane claims, and bounds concurrency and execution.
The human operator converses with an orchestrator, which launches the deterministic supervisor.
Workers do not spawn other agents or inherit each other's transcripts.
Own memory means isolated context, not persistent memory.
Shared-login profiles require trusted repository opt-in and separate role/run attribution; strict profiles retain separate credentials.
**Each lane ends terminal or parked**, and a parked or failed lane does not cancel independent lanes.
The approved architecture and its limitations are recorded in [ADR 0010](.decisions/0010-deterministic-supervisors-and-isolated-role-workers.md).

**`agent-pipeline board`** is what both of you read. You read it to observe; the orchestrator reads it to choose work. One derivation with two readers is deliberate: a driver picking lanes from a different derivation than the one its operator is watching gives two answers to one question.

The board sorts every open lane into one phase, and only one of them is yours:

| Phase | Meaning |
| --- | --- |
| `needs-operator` | `ready-for-human` or `parked`. Yours, and the orchestrator will not touch it. |
| `in-flight` | An agent is working. |
| `available` | Unclaimed and pickable. |
| `done` | Merged. |
| `outside` | Open, but carries no `status:` label, so it is not in the pipeline. |
| `defective` | Several `status:` labels, or one nobody recognises. Routes nowhere. |

A repository the board could not read appears under `unreachable` with its reason and **never** under `projects` with an empty lane list. "I could not look" and "there is nothing there" are opposite answers, and a readout that merges them reports a quiet all-clear over a repository it never reached. `--claims` adds a per-lane claim read (bounded to states where a claim could stand); without it, every `claim` field is absent, which means _not read_ rather than _no claim_.

You observe **in aggregate and asynchronously**. Watching lane by lane in real time makes you the orchestrator again, which is the thing delegating exists to prevent.

Two properties are worth knowing before you rely on them.

**A ruling that stays in the session did not happen.** A correction made inside a session is lost at the next `/clear`, so the same wrong behaviour returns and costs attention again. `adr` is how a correction outlives the session, and the rule is recorded as [ADR 0003](.decisions/0003-rule-and-record-never-argue-with-the-agent.md).

**A handoff pack is not `/compact`.** It splits a **proven** half the CLI derives from the repository and the board from an **asserted** half that is explicitly marked as the session's own word, and it binds the prose with a digest so a later edit is detectable. On read, the CLI keeps the sealed `proven` snapshot, re-derives `current`, and reports field-by-field `drift`. An empty drift list means a complete match; failed reads of recorded fields return non-OK. A different checkout or missing local baseline in an older pack reports affected fields as `notComparable`, with `drift: null` and remaining changes in `comparableDrift`, while preserving the asserted half. `nextActStale` warns when the sealed PR closed or merged since sealing, or the sealed branch is absent from the remote, even if never pushed. `remoteBranch` reports current presence in its `current` field, or `null` when the pack lacks a branch; in that case a false stale flag is not an all-clear. All new state is computed only when reading, and the sealed schema stays unchanged so older CLIs can decode new packs. The successor still re-verifies the asserted half. `/compact` hands over an unlabelled blend of the two. A pack records what a session believed; it confers no permission.

Sealing preserves the existing behavior, including in `--dry-run`: a detached HEAD or unreadable branch omits `branch`, and an unreadable or invalid head omits `headSha`. Reading reports missing baselines as not comparable and still returns the asserted half. An unreadable working-tree state still fails before posting. The branch may be unpushed; remote presence is checked only when reading. Uncommitted work is allowed and recorded.

### Example

Suppose issue `#123` requests an API endpoint and React screen.

1. A credential-scoped triager inspects the issue and repository and classifies the requested work.
2. A builder acquires a separate lane claim, creates an isolated worktree, changes FastAPI and React code, and runs the exact argv commands declared in `.agent-pipeline.yml`.
3. The CLI records successful evidence bound to the resulting commit SHA and opens a pull request with declared deviations.
4. A separate reviewer reads the issue, trusted base policy, immutable diff, CI state, and evidence.
5. The reviewer posts SHA-bound verdicts for every namespace derived from the changed paths.
6. The shipper rechecks the current SHA, required verdicts, CI, human gates, and merge queue immediately before requesting merge.
7. An external deployment system executes deployment, and the CLI reconciles its evidence and production authorization without deploying anything itself.

If another commit is pushed at step 5 or 6, the old evidence and verdicts become stale and cannot authorize the new code.

If the base branch advances, `operate next-state` routes an unqueued stale PR to a builder `build sync` stage before CI or review routing, even with no verdict on its head. `agent run --role builder --issue <number>` can perform that stage; an explicitly requested reviewer stage and `ship check` still refuse the stale head with `STALE`. The existing active merge-queue exception is unchanged.

An approved PR in `ready-to-ship` can take this same sync path without human retriage. It must start clean at the published PR head and supply `--pr`; a current or queued head cannot use this exception. The guarded sync returns the issue to `review` before merging, so other builder work is not permitted while it remains `ready-to-ship`. After publication, fresh verification, CI, and independent approval are required on the new head; the old approval cannot authorize it.

If `build sync` reports a conflict and confirms a clean restoration, the builder retries once with `--keep-conflicts`, resolves only the reported conflicted files while preserving both changes, and completes the merge with `--continue`. It then prepares the new head and reruns required verification without reusing old evidence. A resolution that would expand the issue's scope or alter the base change's behaviour stops for the operator instead; raw Git merge, rebase, and force push are never permitted.

If `main` advances while a builder is editing, `build commit` synchronizes the exact trusted base before committing the scoped changes and records the synchronization in its outcome. Managed dirty continuations also synchronize instead of parking `DIRTY`. Tracked, staged, and untracked work is saved in a Git-owned snapshot, outside published branch history and the shared stash. Snapshot creation uses an explicit temporary index only for local Git `read-tree`, `add`, and `write-tree`; ambient overrides, transport probes, and verification commands cannot inherit it. The outcome's `snapshotRef` retains both the original index and worktree; if staging alone cannot be reapplied, `indexRestored: false` reports that the original index remains in that snapshot while the edits are restored. Conflicts return `BLOCKED` with their paths and preserved-work snapshot. The supervisor launches a builder repair in the same worktree, without running setup on conflict markers. The builder resolves the reported paths, runs `build sync --continue`, commits any retained edits, then prepares the resulting head and freshly verifies. Dirty preparation remains supervisor-only. The final published head must still descend from the current trusted base.

A repair worker may resume local commits that descend from the published PR head. Guarded `build sync` and `build prepare` report the validated heads and inherited commits in `data.repair`; the next builder freshly verifies and pushes that local head without needing another commit. A repair stage that commits without publishing reports `delivery: "committed-unpushed"` and `BUILD_PUSH_REQUIRED` (exit 21), not delivery success. Resume it through the supervisor. A non-descendant stops with `OPERATE_RECOVER_REQUIRED` (exit 22) and an `operate recover` argv for checking stopped lane ownership before operator reconciliation; recovery does not reset or discard diverged history.

For CI `build-repair` stages, the supervisor includes untrusted CI findings in the builder brief. Read-only `build ci-findings --issue <number> --lane-nonce <nonce> --pr <number> --sha <published-head>` reads failing check names, run IDs, and failing-step log tails through the CLI using the builder's existing credential, without changing synchronization or conflict recovery. Repair `build prepare` also returns these findings. They are bound to the exact published PR head, and each step's excerpt is capped at 4,096 UTF-8 bytes. Findings distinguish `present`, proven `empty`, and explicitly `unreadable` states; unavailable logs never become an all-clear. Builders fix the CI failure first within the issue contract and run the failing command locally before pushing, without gaining new GitHub authority or running `gh`.

Each check receives only its own Actions job's steps, and unreadable sibling logs do not discard readable checks. The full findings JSON is capped at 32,768 UTF-8 bytes, including escaping and metadata; overflow omits trailing checks, records `omittedChecks`, and marks findings `unreadable` while retaining the readable prefix.

A failed check's logs remain explicitly `unreadable` while sibling jobs keep its workflow running, without making review-repair preparation stale. With an older CLI, missing CI fields are not empty findings: builders check the build command inventory with `agent-pipeline build prepare --help` and use the CI verb only when advertised and allowed by the supervisor. Unsupported CI diagnostics stop a CI `build-repair` stage for an operator to align the CLI and plugin; review-only repairs may continue with trusted findings while reporting that limitation. Workers never fall back to direct GitHub access.

Local validation uses the CLI's explicit changed-file inventory, preserved by
credential-scoped verification. If an older installed CLI omits
`AGENT_PIPELINE_CHANGED_FILES`, `pnpm validate:local` reports the fallback and runs
the complete `pnpm validate`; malformed or empty inventories still fail. Any
`plugin/` change also runs `node plugin/scripts/validate.mjs` locally and fails
verification if the validator fails; other diffs omit this extra check.
The local validator inventories integrity-job coverage and CI-only reasons,
with a regression test that rejects unaccounted-for CI steps.
Required CI always runs full validation. Local CLI tests use at most two workers to avoid
delivery-suite contention, while CI retains up to six; fixture cleanup retries
transient removal errors without suppressing exhausted failures.
Reviewers flag adapter, configuration and worker-brief
dependencies on unreleased CLI behavior unless a tested backward-compatible fallback
preserves required behavior. See [local verification and required CI](OPERATOR.md#local-verification-and-required-ci).

## What it does not do

- It does not make an unconfigured repository autonomous.
- It does not replace branch protection, CODEOWNERS, environment reviewers, or merge queue.
- It requires structured SHA-bound verification evidence rather than a free-text statement that tests passed.
- It does not let a builder approve its own work.
- It does not accept an untrusted PR's shell snippets as command policy; declared verification commands can still execute repository code and require a suitable execution boundary.
- It does not bypass missing GitHub features or administrative policy.
- It does not expose production automatically under the default policy.
- It does not run agents continuously without an explicit supervisor invocation or an external scheduler.
- It does not provision role identities, silently substitute shared credentials, or act as an operating-system sandbox.

Verification evidence remains an authenticated builder attestation, not independent proof that arbitrary code executed safely or honestly.
Runtime hooks can time out fail-open, so the CLI also enforces managed-role command ACLs and launchers restrict available tools.
Those controls do not replace least-privilege credentials, an appropriate host/container boundary, or independent GitHub protections.

## Requirements

### Local tools

| Requirement | Minimum | Purpose |
| --- | --- | --- |
| macOS, Linux, or WSL | Current supported release | Native Windows is not supported without WSL. |
| Git | Current stable | Repository and worktree operations. |
| Node.js | 24 | Build and run the deterministic CLI. |
| pnpm | 10 | Install and build the workspace. |
| Claude Code | 2.1.218 | Load plugin agents, skills, and enforcement hooks. |
| Copilot CLI | Current supported release | Optional alternative runtime with explicit tool permissions and command hooks. |
| GitHub CLI `gh` | Current stable | All local GitHub reads and writes. |
| `jq` | Current stable | Bootstrap and installation verification. |
| Python | 3.11 or newer | Apply and validate target GitHub templates. |

The FastAPI and React reference application additionally uses `uv`, Python 3.12, and the Node and pnpm versions declared by the fixture. Docker is required only for validating the reference containers.

### GitHub access

The operator onboarding a repository needs:

- read and write access to repository files, issues, pull requests, labels, and Actions;
- repository administration access for rulesets, environments, and merge queue;
- `read:org` when CODEOWNERS teams or organization membership must be resolved;
- permission to configure Actions access when this private repository supplies reusable workflows to another private repository.

Merge queue, environment reviewers, and repository rulesets depend on the GitHub plan and organization policy. The pipeline parks rather than bypasses a required feature that GitHub does not expose.

## Install

### Personal pinned installation

The accompanying dotfiles repository installs the private release at a pinned tag:

```bash
~/.dotfiles/install-agent-pipeline.sh
```

To also install the user-scoped Copilot integration and its manual-only orchestrator agent, invoke it with `AGENT_PIPELINE_INSTALL_COPILOT=1`.
The default installer does not modify Copilot hook configuration.

The installer:

1. clones `atilayyuri/agent-pipeline` into `~/.local/share/agent-pipeline`;
2. checks out the configured release tag;
3. installs dependencies with the frozen lockfile;
4. builds the CLI and links it at `~/.local/bin/agent-pipeline`;
5. registers this repository as the `ai-native-pipeline` Claude marketplace;
6. installs or updates `agent-pipeline@ai-native-pipeline`.

Override the pinned release or checkout location only when testing a reviewed upgrade:

```bash
AGENT_PIPELINE_REF=v0.3.11 \
AGENT_PIPELINE_HOME="$HOME/.local/share/agent-pipeline" \
~/.dotfiles/install-agent-pipeline.sh
```

### Manual installation

Authenticate GitHub and clone the private repository:

```bash
gh auth status
gh repo clone atilayyuri/agent-pipeline ~/.local/share/agent-pipeline
cd ~/.local/share/agent-pipeline
git checkout --detach v0.3.11
```

Install and build the pinned source:

```bash
pnpm install --frozen-lockfile
pnpm --filter @ai-native-pipeline/cli prepack

mkdir -p ~/.local/bin
chmod 0755 packages/cli/dist/bin.js
ln -sfn "$PWD/packages/cli/dist/bin.js" ~/.local/bin/agent-pipeline
```

Register and install the Claude Code plugin:

```bash
claude plugin marketplace add "$PWD"
claude plugin install --scope user agent-pipeline@ai-native-pipeline
```

Restart Claude Code after installation or an update.

### Verify installation

```bash
agent-pipeline --version
agent-pipeline --help
claude plugin list --json \
  | jq '.[] | select(.id == "agent-pipeline@ai-native-pipeline")'
```

The expected CLI version for this release is `0.3.11`.
The plugin record must report version `0.3.11` and `enabled: true`.
The CLI package includes its own documents, decision corpus, plugin, and integration resources, including when installed from a release tarball.
For role credential setup, bounded execution, and opt-in Copilot/Claude hooks, see [managed runtime operations](docs/operations/managed-runtime.md).
Installing without those credentials leaves managed execution blocked.
Managed Copilot workers size background-task waiting from trusted adapter command/setup timeouts, capped by the worker deadline; unfinished background work fails the stage instead of claiming successful delivery.

## Set up a target repository

Installation makes the engine available but does not alter application repositories. Each target repository must explicitly adopt and review its own adapter, GitHub policy, commands, and human approval boundaries.

### 1. Inspect the repository

Run from a clean target repository:

```bash
agent-pipeline onboard inspect
agent-pipeline init --dry-run
```

The inspection detects repository characteristics and proposes a project adapter. Review generated commands and paths rather than accepting guessed policy automatically.

### 2. Create the repository adapter

Generate the adapter:

```bash
agent-pipeline init --output .agent-pipeline.yml
```

Edit `.agent-pipeline.yml` to define:

- project identity and default branch;
- trusted actor identities for builder, reviewer, shipper, and human approvers;
- argv-based install, lint, typecheck, test, build, integration, and deployment commands;
- command timeouts and minimal environment allowlists;
- required and optional-gating CI checks;
- code, documentation, control-plane, security, and high-risk path patterns;
- merge strategy and whether merge queue is mandatory;
- deployment evidence and production release authorization.

Commands are arrays of arguments rather than shell snippets. They may invoke `just`, Make, package scripts, `uv`, Docker Compose, or another repository-native task runner.

Existing repository labels can be mapped without relabeling issues:

```yaml
lifecycle:
  statusAliases:
    ready: ready-for-agent
    blocked: parked
```

This reviewed adapter option renames labels, not states or transitions. All
readers accept the aliases, writers prefer them, and duplicate status labels
remain malformed. `config validate` rejects canonical alias keys and duplicate
alias keys case-insensitively, plus duplicate targets, unknown states and aliases
for pipeline-owned states. With aliases,
`onboard inspect` and `repository doctor` report the effective label inventory in
`data.statusLabels.present` and `.missing`, without proposing canonical labels
for aliased states. No aliases means unchanged label behavior. See
[status label compatibility](OPERATOR.md#keep-your-repositorys-status-labels)
for allowed targets and setup details.

`onboard inspect` validates an existing adapter before preserving nonempty
aliases. Invalid alias-bearing configuration returns `CONFIG_INVALID`; correct
the reported errors before retrying. Adapters without aliases (including an
empty map) retain the existing default-proposal behavior, even when invalid;
use `config validate` to diagnose them.

Validate the adapter and local repository:

```bash
agent-pipeline config validate
agent-pipeline repository doctor
```

`repository doctor` reports each configured role credential's GitHub token expiry
as `present` with a UTC date, `absent` when GitHub reports no expiry, or
`unreadable`. It warns within 30 days and returns `UNAUTHORIZED` for a reported
expired token. `operate run` logs the same warning at startup without blocking
work merely because a token is nearing expiry. These checks are read-only and
never print token values. See [token renewal](OPERATOR.md#renewing-the-bot-token).

### 3. Install GitHub templates

Copy templates from the same trusted, pinned pipeline checkout:

```bash
PIPELINE_HOME="$HOME/.local/share/agent-pipeline"

mkdir -p .github/rulesets
cp -R "$PIPELINE_HOME/templates/github/ISSUE_TEMPLATE" .github/
cp -R "$PIPELINE_HOME/templates/github/workflows" .github/
cp "$PIPELINE_HOME/templates/github/CODEOWNERS" .github/CODEOWNERS
cp "$PIPELINE_HOME/templates/github/PULL_REQUEST_TEMPLATE.md" .github/PULL_REQUEST_TEMPLATE.md
cp "$PIPELINE_HOME/templates/github/labels.json" .github/labels.json
cp "$PIPELINE_HOME/templates/github/bootstrap-labels.py" .github/bootstrap-labels.py
cp "$PIPELINE_HOME/templates/github/required-checks.json" .github/required-checks.json
cp "$PIPELINE_HOME/templates/github/validate-installation.py" .github/validate-installation.py
cp "$PIPELINE_HOME/templates/github/rulesets/default-branch.json" .github/rulesets/default-branch.json
```

Replace every placeholder before committing:

- repository owner and name;
- CODEOWNERS users or teams;
- the full immutable workflow commit SHA;
- the exact CLI version;
- required check names;
- default branch and merge behavior;
- control-plane and production environment names.

Do not copy `templates/github/distribution-workflows`. Those workflows protect this distribution repository rather than ordinary target repositories.

### 4. Bootstrap labels

```bash
python3 .github/bootstrap-labels.py \
  --repo OWNER/REPOSITORY \
  --manifest .github/labels.json
```

The bootstrap creates or updates pipeline labels and leaves unrelated labels intact.
If `lifecycle.statusAliases` is configured, replace the corresponding canonical
names in the copied manifest with the alias names before running the bootstrap.

### 5. Configure GitHub protection

Create a `control-plane-approval` environment with independent human reviewers and no secrets. Create a separate `production-release` environment for production authorization and deployment secrets.

Replace placeholders in `.github/CODEOWNERS`. Control-plane owners must be humans independent from autonomous builders.

Configure the default-branch ruleset to require:

- pull requests;
- approving reviews and CODEOWNERS review;
- approval from someone other than the last pusher;
- dismissal of stale approvals;
- resolved conversations;
- required checks on the current SHA;
- blocked force pushes and deletion;
- no autonomous actor in a bypass list.

Enable merge queue when `.agent-pipeline.yml` declares `merge.requireQueue: true`. All required CI callers must execute for both `pull_request` and `merge_group`.

See [Target repository GitHub bootstrap](docs/operations/target-repository-bootstrap.md) for the complete procedure.

### 6. Test before enforcement

Commit the adapter and caller workflows before making their check names mandatory. Open a controlled test pull request and record the exact check context names GitHub creates. Update `.github/required-checks.json` and the ruleset with those observed names.

Validate the live installation:

```bash
python3 .github/validate-installation.py --repo OWNER/REPOSITORY
```

Do not enable autonomous merging until normal, control-plane, stale-evidence, failed-CI, and merge-queue scenarios have all behaved as expected.

## Use the pipeline

Ordinary Claude and Copilot sessions do not activate Agent Pipeline.
From an onboarded target repository, explicitly start the conversational orchestrator.

Claude:

```bash
claude --agent agent-pipeline:orchestrator
```

Copilot interactive:

```text
Run `copilot --effort high`, enter `/agent`, and select `agent-pipeline-orchestrator`.
```

Copilot non-interactive:

```bash
copilot --agent agent-pipeline-orchestrator --effort high --allow-all-tools \
  --prompt "show me the pipeline state"
```

The Copilot profile uses `disable-model-invocation: true`.
It is never inferred or selected automatically.
Install it explicitly with:

```bash
agent-pipeline integration install --runtime copilot --scope user
```

Inside an explicitly selected Claude session, the front door remains available:

```text
/agent-pipeline:front-door
```

On a repository without an adapter, use:

```text
/agent-pipeline:onboard
```

Drive a specific issue or pull request:

```text
/agent-pipeline:operate 123
```

Explicit stage entry points are:

```text
/agent-pipeline:report
/agent-pipeline:triage 123
/agent-pipeline:plan-epic 123
/agent-pipeline:check-epic-plan 123
/agent-pipeline:build 123
/agent-pipeline:review 456
/agent-pipeline:heal-ci 456
/agent-pipeline:ship 456
```

The operator's own skills are usually reached by saying what you want rather than by typing a path, and they are also addressable directly:

```text
/agent-pipeline:grilling
/agent-pipeline:graduate
/agent-pipeline:adr
/agent-pipeline:handoff 123
/agent-pipeline:test-audit <test files or one test folder>
/agent-pipeline:architecture-audit <one repository-relative folder>
/agent-pipeline:deslop-comments <files or one repository-relative folder>
/agent-pipeline:orchestrate 12 34 56
```

The normal lifecycle is:

```text
report -> triage -> plan epic -> validate plan -> build -> review -> ship
                                                        -> heal CI
```

Humans retain authority over unresolved product and architecture decisions, epic intent, control-plane changes, destructive operations, production release, and unknown exceptional states.

### Use the CLI directly

The Claude plugin invokes the same CLI commands an operator can inspect manually. Normal command outcomes are JSON, making them suitable for agents and automation.

Inspect current workflow state:

```bash
agent-pipeline status 123
agent-pipeline operate next-state 123
```

Validate configuration and repository prerequisites:

```bash
agent-pipeline config validate
agent-pipeline config user
agent-pipeline repository doctor
```

Observe every registered project at once:

```bash
agent-pipeline board
agent-pipeline board --phase needs-operator
agent-pipeline board --project owner/alpha --claims
```

Report stranded lanes for a scheduled run, announcing each stranding once:

```bash
agent-pipeline sweep
agent-pipeline sweep --project owner/alpha --parked-days 14 --dry-run
```

The sweep reports lanes whose claim lapsed and lanes parked longer than the threshold.
It never merges, reruns, or dispatches.
See [sweeping for stranded lanes](docs/operations/managed-runtime.md#sweeping-for-stranded-lanes) for scheduling.

Open a lane's pull request with its verified evidence:

```bash
agent-pipeline build open-pr --issue 123 --lane-nonce <nonce> --evidence evidence.json \
  --title "feat(api): add the orders endpoint" --body "Adds GET /orders." --deviations "None."
```

The CLI checks the title and deviations against the installed PR policy before it calls GitHub, and returns `INVALID_INPUT` on a mismatch.
The title must use Conventional Commits syntax: a type such as `feat`, `fix`, or `docs`, an optional scope in parentheses, a colon, and a description.
`--deviations` must be exactly `None.` or a bullet list in which every entry has a `Reason:` line and an `Impact:` line.
`--body` becomes the `## Summary` section, and the CLI writes the `## Issue contract`, `## Verification`, `## Deviations`, and `## Evidence` sections itself.

Read and write the decision corpus:

```bash
agent-pipeline decide list --status accepted
agent-pipeline decide show --id 0003
agent-pipeline decide scope --portable true
agent-pipeline decide next --tier global
```

Pack and resume a session:

```bash
agent-pipeline handoff capture --issue 123
agent-pipeline handoff seal --issue 123 --asserted-file pack.md
agent-pipeline handoff read --issue 123
agent-pipeline handoff claim --issue 123 --nonce 1234abcd
```

Before continuing a sealed pack, read it and claim it with a session nonce of exactly eight lowercase hex characters. Keep that nonce for retries: the same nonce returns `resumed: true` without another comment; a different nonce returns `CONFLICT` with the holder's actor, nonce, and claim time. Stop and tell the owner rather than continuing a held pack. `handoff read` reports `state: none|sealed|claimed` and a `holder` for a claimed pack. Claims bind to the latest trusted sealed pack; sealing a new pack starts it unclaimed. Claiming uses the operator credential: under `credentials`, bind the `operator` entry's `tokenEnv` to `AGENT_PIPELINE_GITHUB_TOKEN`. It does not grant permission to perform any other action.

### User-level configuration

Unscoped manual commands can run per repository without this file.
Managed workers require explicit repository authentication configuration.
An existing expected GitHub CLI login can serve a shared-login profile only when trusted repository policy explicitly permits it.
Strict role profiles remain the safe default.
See [repository-bound profiles](docs/operations/managed-runtime.md#repository-bound-profiles) for setup and security limitations.
Human-only commands select the `operator` entry in top-level `credentials` independently
of project profiles and still require the authenticated actor to be a trusted
human approver. Supply that credential only to your own invocation, never to
managed workers. See [human-only commands](OPERATOR.md#run-human-only-verbs-yourself)
for configuration and the exact `triage approve` command.
The project registry supplies the cross-project board and the stranded-lane sweep.

`~/.config/agent-pipeline/config.yml` (override the directory with `AGENT_PIPELINE_CONFIG_HOME`, or use `XDG_CONFIG_HOME`):

```yaml
schemaVersion: 1
orchestrator: your-github-handle
projects:
  - repository: owner/alpha
    initiative: Alpha
  - repository: owner/beta
sweep:
  parkedAfterDays: 7
```

An absent file is reported as absent rather than as a failure. A file that exists and does not parse is a failure, because a misconfigured orchestrator identity must never read as none.

The global decision corpus resolves from `AGENT_PIPELINE_DECISIONS`, then the optional `globalDecisions` key, then by discovery from the installed pipeline. Discovery deliberately stops at a `node_modules` boundary: an installed copy must never adopt the host project's `.decisions/` as the law governing the pipeline.

Without `--tier`, `decide show` and `decide list` treat byte-identical same-id records in both tiers as one decision, represented by the global copy. This also applies inside managed worktrees of this repository. Different contents still require `decide show --tier global|project` to resolve the conflict; explicit tier reads and id allocation remain tier-specific.

Preview supported mutations without writing:

```bash
agent-pipeline report \
  --title "Add account search" \
  --body "Search accounts by name and identifier." \
  --dry-run

agent-pipeline ship enqueue --pr 456 --dry-run
```

Inspect a pull request's required review scope:

```bash
agent-pipeline review scope --pr 456
```

Optional `reviews.governedRoots` globs in `.agent-pipeline.yml` compute a separate
`governance` review requirement for matching paths. The list must be nonempty and
match `.agent-pipeline.yml`; `config validate` rejects invalid declarations.
The trusted base-branch list decides, never the configuration in the diff.
On both PR and range shapes and both tiers, matching diffs owe a governance
verdict in addition to their tier's required namespaces; absent roots or no match
preserve existing requirements. Ordinary path coverage and human gates remain.
The supervisor launches separate namespace-scoped reviewer contexts; to run
the governance PR reviewer explicitly:

```bash
agent-pipeline agent run --role reviewer --pr 456 --namespace governance --runtime claude
agent-pipeline review scope --pr 456 --namespace governance
```

Its `data.rubric` judges only accepted-decision contradictions and weakened gates.
Unreadable decisions fail closed; acceptance criteria and code quality stay with
the general reviewer. See [governance setup](OPERATOR.md#governance-review) before
enabling the option, including CLI/plugin compatibility.

This repository's #170 implementation enables governed roots in the same PR
(#213) that introduces support: an explicit release-ordering deviation with no
tested backward-compatible fallback. Older CLIs that do not recognize the key
return `CONFIG_INVALID`, stopping supervisor and reviewer operations after
merge until upgraded. Human acceptance of that rollout risk and a coordinated
supporting CLI/plugin installation are required; the disclosure is not approval.
Defer merge if the rollout cannot be arranged. Other repositories should install
a supporting release before enabling the option.

Scope fails closed when current-head build evidence is missing or stale.
On success, `data.verification` contains `{ sha, evidenceDigest, verified: true }`
for the exact `data.headSha`; the existing `data.evidenceDigest` is retained.
`data.commits` lists the PR commits oldest first, ending at `data.headSha`, each with
`sha`, `parents`, `author`, `committer`, and `subject`. Scope fails closed if that
history is empty, exceeds 249 commits, or does not end at the reviewed head.
Machine artifact markers are stripped from `data.untrusted.body`, while narrative
and disclosed deviations are preserved. Reviewers must use the CLI's verification
result, not re-judge evidence freshness from PR text.

Scope reports `data.authenticationMode` and `data.actorIndependenceEnforced`.
In strict mode (the default), `data.disallowedReviewers` lists actors that cannot post a verdict.
In shared-login mode, actor independence is not enforced and that list is empty; role authorization and a fresh managed reviewer run distinct from the builder's run are still required.
Use `review post --dry-run` as the authoritative eligibility check; the checked actor is `data.verdict.actor`.
Shared-login does not waive independent human approval for control-plane or high-risk changes.

Review a commit range on one branch instead of a pull request:

```bash
agent-pipeline verify commands --issue 12 --lane-nonce UUID --base BASE_SHA --branch epic/7
agent-pipeline verify write --issue 12 --evidence PATH --lane-nonce UUID
agent-pipeline review scope --issue 12 --branch epic/7 --base BASE_SHA --head HEAD_SHA
agent-pipeline review post --issue 12 --branch epic/7 --base BASE_SHA --head HEAD_SHA \
  --namespace code-review --verdict approve --summary "..." --dry-run
agent-pipeline review check --issue 12 --branch epic/7 --base BASE_SHA --head HEAD_SHA
```

The range flags and `--pr` are mutually exclusive, and `data.shape` reports `range` or `pull-request`.
Range artifacts (`range-record`, `range-evidence`, `range-verdict`) are posted on the issue, and the range is read only from local Git objects.
They bind `data.range.contentDigest`, a SHA-256 over a pinned, normalized `base..head` diff that keeps each hunk's start lines.
A rebase that keeps the changed lines and where they land keeps them; a content change or lines inserted above a hunk void them.
They are current while their `configDigest` matches the live default-branch policy.
The range must be linear, `base` must be an ancestor of `head`, and `head` must be on the local branch.
`review check` succeeds only when every required namespace has a latest independent `approve` for the current content digest; otherwise it is `BLOCKED` with `data.missingVerdicts`.
A pull request verdict never satisfies `review check`, and a range verdict never satisfies `ship check`.

Assemble an epic on one branch with one pull request:

```bash
agent-pipeline epic materialize --epic 7 --dry-run
agent-pipeline epic materialize --epic 7
agent-pipeline operate next-state --issue 7
```

Once the epic plan is approved and checked, a human approver runs `epic materialize`.
It creates one child issue per plan task, or adopts children it already created, and records the links as trusted `epic-child` and `epic-children` comments; once a run completes, a rerun creates nothing.
Each new child starts as ready-for-human and moves to ready-for-agent only after its `epic-child` link is posted, so an interrupted run leaves no unlinked child that an agent could route, claim or open alone; the rerun adopts that child and finishes it.
If a child in the epic's current `epic-children` record is closed or no longer linked to its task, `epic materialize` refuses with `BLOCKED` and creates nothing, so a child closed by hand is never recreated; reopening it lets the rerun succeed.
The epic issue's own lane is the epic branch, and each child lands on it as commits under a child claim that carries the epic lane's nonce.
`operate next-state` on the epic routes the first unfinished child to the builder, then its commit range to the reviewer, so each review judges only that child's range.
A `request-changes` range verdict sends the child to repair on the same branch, with no push and no CI run.
A child is never routed or opened alone: `operate next-state` on a child stops and names its epic, and `build push` or `build open-pr` on a child is `BLOCKED`.
`build open-pr --issue 7` opens the single pull request only when the branch from the trusted base to its head is exactly every child's reviewed range in plan order, and it reports the first failing child otherwise.
A rewrite of the epic branch keeps a child's verdict only when that child's changed lines and hunk starts stay the same; when lines shift above a hunk, routing stops on that child, and a human parks it and returns it to ready-for-agent so the builder records a new range for review.
That pull request closes the epic and every child, then gets the usual whole-PR review, checks and human gates before one merge, which records every child as merged.

Inspect CI healing eligibility:

```bash
agent-pipeline heal-ci inspect --pr 456
```

Check merge and release gates without mutating GitHub:

```bash
agent-pipeline ship check --pr 456
agent-pipeline deploy check --pr 456
agent-pipeline release check --pr 456
```

Run command-specific help before using a mutating verb:

```bash
agent-pipeline claim --help
agent-pipeline review --help
agent-pipeline ship --help
```

## Development

Install dependencies and run the complete repository validation:

```bash
pnpm install --frozen-lockfile
pnpm validate
node --test plugin/scripts/*.test.mjs
node plugin/scripts/validate.mjs
claude plugin validate ./plugin
node templates/github/validate-workflows.mjs
pnpm --filter @ai-native-pipeline/cli smoke:package
```

Verify the reference application:

```bash
make -C examples/fastapi-react-monorepo verify
```

Docker validation is separate:

```bash
docker compose \
  -f examples/fastapi-react-monorepo/compose.yml \
  build
```

## Upgrade

Treat a pipeline upgrade as a control-plane change. Upgrade the CLI version, reusable workflow commit SHA, plugin version, and target adapter in one reviewed change.

For the pinned personal installation:

```bash
AGENT_PIPELINE_REF=vNEXT ~/.dotfiles/install-agent-pipeline.sh
```

Restart Claude Code after the installer updates the plugin. Run adapter validation, the full target CI suite, policy checks, evidence validation, and a merge-queue test before merging the upgrade.

## Troubleshooting

### Plugin commands are missing

Confirm the plugin is installed and enabled:

```bash
claude plugin list --json \
  | jq '.[] | select(.id == "agent-pipeline@ai-native-pipeline")'
```

Restart Claude Code or run `/reload-plugins`.

### The CLI cannot read GitHub

```bash
gh auth status
gh repo view
```

The CLI does not silently replace missing GitHub authority with local state.

### Adapter validation fails

```bash
agent-pipeline config validate
agent-pipeline repository doctor
```

Fix the reported contract or repository precondition. Do not bypass a failed adapter with an alternate configuration path.

### Merge queue is unavailable

`PARKED_MERGE_QUEUE_UNAVAILABLE` means queue policy is required but cannot be verified or used. Ask a repository administrator to enable it or approve a reviewed control-plane policy change.

### A verdict or evidence became stale

Any new pull request commit invalidates evidence and verdicts bound to the previous head. Rerun verification and independent review at the current SHA.

## Documentation

Builders must update `OPERATOR.md`, `README.md`, and `ROADMAP.md` whenever a change affects an operator-visible verb, flag, label, role, skill, limit, or setup step. Reviewers request changes when those updates are missing, including in the trivial tier.

Required CI includes `pnpm docs:check` in `pnpm validate`: relative Markdown link targets must resolve in every Git-tracked `.md` file, and backticked repository paths must exist in `OPERATOR.md`, `README.md`, `AGENTS.md`, and `plugin/**/*.md`. Both file inventories fail closed when empty. See [the checker](scripts/check-docs.mjs) for exact exceptions for runtime artifacts and target-repository examples.

Both full and local validation then run `pnpm leaks:check`, which tests and scans
the whole Git-tracked tree for machine-local macOS, Linux and Windows home paths,
including source and code fences. Matches report file, line and shape; NUL-byte
binary files are skipped and counted. Empty inventories and unreadable tracked
files fail closed. Windows drive letters require a non-letter boundary, so a
scheme or hostname before a macOS home path does not change its shape.
Exceptions are exact strings scoped to one file with a written
reason; the only initial exception is the deliberate launchd placeholder in
`docs/operations/managed-runtime.md`. See [the scanner rules](scripts/README.md#machine-local-path-checks).

The separate `Secret scan` CI job uses checksum-verified gitleaks v8.30.1 with
fully redacted findings. Pull requests and merge groups scan merge-base-to-head
commits; pushes to `main` scan the pushed range. Missing bases, empty ranges,
findings and tool errors fail closed, and a failed or skipped scan fails
`Required CI / Aggregate required checks`. Local and full validation run
`pnpm test:secret-scan` regressions; the released binary runs in CI.
See [secret scanning](scripts/README.md#secret-scanning) for finding triage,
exact file-and-pattern exceptions and the operator-only throwaway-PR check.
Changing the repository ruleset's required-check list remains an operator act.

Start with whichever question you actually have.

| Page | Answers |
| --- | --- |
| [OPERATOR.md](OPERATOR.md) | I am running this. What is my job, what do I say, and what should I watch out for? |
| [ROADMAP.md](ROADMAP.md) | What is being built next, in what order, and why that order? |
| [AGENTS.md](AGENTS.md) | I am an agent. What are the rules and which verb answers my question? |
| [Global decision corpus](.decisions/README.md) | What rules govern pipeline behaviour, and how do I add one? |
| [Architecture design](docs/specs/2026-08-19-ai-native-pipeline-design.md) | What is the whole system, precisely? |

- [Target repository GitHub bootstrap](docs/operations/target-repository-bootstrap.md)
- [GitHub enforcement and trust model](docs/operations/github-enforcement.md)
- [Claude Code plugin reference](plugin/README.md)
- [FastAPI and React reference repository](examples/fastapi-react-monorepo/README.md)

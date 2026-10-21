# Managed runtime operations

## Setup and authority

Managed execution supports Claude and Copilot.
It is an explicit, bounded CLI invocation, not a daemon.
The deterministic supervisor owns lane routing, worktrees, claims, heartbeats, cancellation, and GitHub read-back.
A builder keeps its lane worktree across stages. After `ship enqueue` confirms
that its pull request merged, the CLI automatically retires that lane's
worktree, local branch, and lane record.
Each reviewer, shipper, or CI-healer stage runs in a new detached checkout, and the supervisor removes that checkout when the lane run ends, including after a timeout or cancellation.
Workers receive one role and no previous worker transcript.
Plan proposals awaiting human approval and checked epics awaiting explicit child-issue materialization remain visibly operator-owned on the board.
Materializing child issues and epic assembly are not implemented by this runtime.

Retirement is skipped while a merge is only queued or auto-merge is enabled.
It is also refused without removing anything when the managed builder worktree
has uncommitted or untracked files, is no longer on its recorded branch, or its
HEAD differs from the merged pull request head. The ship result still reports
the confirmed merge and separately reports the refusal. An operator can retire
such a lane after resolving the condition:

1. Ensure the worktree contains only the merged pull request head, or preserve
   any needed work elsewhere.
2. Remove the old managed worktree with `git worktree remove`, delete its local
   branch, and delete `.git/agent-pipeline/lanes/<n>.json`.

The human is the operator, who converses with the `orchestrator` agent or `orchestrate` skill.
The orchestrator launches the deterministic supervisor rather than becoming a builder or reviewer.
Own memory means isolated worker context, not persistent memory.

### Claim history and compatibility

Each claim token retains an immutable acquisition comment, at most one mutable heartbeat comment, and an immutable release comment.
A normal completed run uses two comments without renewal or three with any number of heartbeats.
Repeated runs retain separate tokens and their history; they do not reuse an old claim.
New comments include a visible summary rather than only a hidden artifact.

The heartbeat stores its original creation time, acquisition comment ID, latest renewal time, preceding expiry, current expiry, and recorded renewal count.
GitHub's creation and update timestamps validate the snapshot; the first heartbeat must continue its acquisition window.
Acquisition age and comment ID, not heartbeat edit time, determine the winner.
`claim status` reports live contenders, lapsed claims, and released claims separately; `abandoned` means there are lapsed claims and no live winner.
It also reports the CLI's own `now`, and each claim carries `live` and `remainingSeconds` computed from that clock, so a worker never compares `expiresAt` with a guessed time.

Release remains a separate terminal record: an in-flight heartbeat cannot undo it.
Renewal re-reads the winner before writing, refuses lapsed or non-advancing windows, checks the expected body before replacing a heartbeat, and verifies the winner, exact renewed window, and complete snapshot afterward.
GitHub comment replacement is not an atomic compare-and-swap; identical simultaneous replacements coalesce, and conflicting read-back reports `UNKNOWN`.
If simultaneous first renewals post duplicate heartbeat comments, the lowest comment ID is the token's only heartbeat and later duplicates never extend the claim.
Renew well before expiry.
A transient GitHub failure during renewal does not stop a running builder while
there is time to retry safely: the supervisor keeps the worker running and
retries at the normal renewal cadence. It reserves at least five seconds, or one
renewal interval if longer, before the earliest held claim's expiry for cancellation.
A non-transient renewal failure, or insufficient time for another retry before
that safety deadline, cancels the worker and reports the last renewal error in
the lane result. Reaching the safety deadline reports `STALE` and retains the
last failed renewal's code, message, and diagnostics. The deadline stays armed
even while a renewal request is in flight and covers every held claim, including
epic children; renewing the epic does not extend a child's lease.
The deadline stops when the worker step ends, before awaiting any
in-flight renewal or reading its next route.
If GitHub read-back also fails after cancellation, the lane still reports
`claim-renewal-failed` and includes both errors.
A heartbeat stored outside its window does not extend the claim.
This covers a GitHub write arriving after the preceding window closes and a GitHub timestamp more than the allowed clock skew from the client timestamp.
The claim keeps its acquisition window and lapses when that window closes, so status, release, and takeover keep working.
`claim status` marks such a claim with `heartbeatOutsideWindow`, and the renewal that wrote it reports `STALE`.
A later renewal that lands in time while the acquisition window is still live extends the claim again, unless the heartbeat comment itself was created outside the allowed clock skew.

Existing version-2 append-only acquisition, renewal, and release comments remain readable and are neither edited nor deleted.
The next renewal of a live legacy token creates a version-3 heartbeat anchored to its first acquisition; subsequent renewals replace only that heartbeat.
Its counter starts at one for compact renewals, while earlier renewal history remains in the legacy comments.
The hidden `agent-pipeline:claim:v1` envelope is unchanged.
Older CLI versions cannot read version-3 records and fail closed, so upgrade all claim readers and writers before enabling compact renewal.
An append-only writer racing a compact snapshot also fails closed if it introduces a later acquisition window.
The append-only format described in ADR 0005 remains a supported legacy read format; live-renewal and lapsed-claim semantics are unchanged.

The durable audit is the original acquisition, latest heartbeat snapshot and counter, and terminal release, not an immutable event log of every heartbeat.
Lapsed claims remain discoverable for recovery; takeover requires a fresh acquisition.
No automatic migration removes past comments or trims human discussion.

### Repository-bound profiles

Configure explicit bindings in `~/.config/agent-pipeline/config.yml`:

```yaml
schemaVersion: 1
orchestrator: your-github-handle
projects:
  - repository: your-github-handle/project
    path: /absolute/path/to/project
    authProfile: personal
authProfiles:
  personal:
    mode: shared-login
    actor: your-github-handle
    source: gh-login
```

The legacy `orchestrator` configuration field names the human operator, not the conversational agent.
`gh-login` captures the token for the pinned expected account inside the CLI process without switching the active GitHub account.
It never prints the token or stores it in configuration or worker prompts.
Alternatively use `source: token-env` with `tokenEnv: PROJECT_GITHUB_TOKEN` and supply that reference through your chosen secret provider.
Do not paste the secret itself into YAML.

Each project must name its profile once `authProfiles` is present.
An unbound repository, missing selected token, unavailable selected login, or unexpected authenticated actor fails closed with no ambient, legacy, or cross-profile fallback.
An organization repository uses the same explicit binding mechanism, with its own profile and expected authorized account.
Ownership never automatically selects strict or shared-login mode.
The multi-project board selects credentials per repository and reports unreachable profiles as blind spots.

The trusted repository adapter must explicitly contain:

```yaml
authentication:
  mode: shared-login
```

Its role allowlists must authorize the expected actor for each desired role.
The same actor may occupy several roles only under this trusted opt-in.
A user profile or modified worktree adapter cannot weaken strict policy on the trusted default/base branch.
Shared-login evidence requires managed role and fresh run attribution, separate builder/reviewer contexts, and per-run verdict/proposal upserts.
Run IDs and local ACLs are workflow attribution, not credential isolation, a security boundary, or native GitHub independent review.
Native GitHub distinct-author approval and all human gates still require the actual independent human action.
In particular, a single-account profile whose only `humanApprovers` entry is also the builder cannot ship control-plane or high-risk changes.
Configure a real independent human approver for those changes; do not remove protected paths or invent another identity to get past the gate.
`ship check` reports the eligible human approvers when this gate blocks, including an empty list when the configuration cannot satisfy it for that PR.
The initial pipeline adapter is a bootstrap proposal until an operator reviews and lands it on the default branch.
Before that, trusted-policy reads and managed claims cannot succeed, even if local `config validate` succeeds.

For stronger isolation, bind a profile with `mode: strict` and a `credentials` map using the role references below.
Each strict profile requires distinct role actors and bindings independent of the human operator.
Include that profile's `credentials.operator` for roleless inspection such as `status` and `board`; the legacy `credentials.orchestrator` alias is also supported within the selected profile.
A global credential entry is never substituted for a missing profile entry.
No profile token substitutes for Claude or Copilot model-service authentication.

Human-only commands are a separate selection: they use the top-level
`credentials.operator`, not the selected profile's operator or worker credential.
Configure its expected human actor and token environment reference as described
in [the operator instructions](../../OPERATOR.md#run-human-only-verbs-yourself).
When profiles are configured, a missing human reference or token fails closed
without consulting the project profile or ambient GitHub authentication.
The trusted `github.humanApprovers` allowlist and managed-worker command denials
still apply. Do not supply this human token to the supervisor or workers.
Legacy unprofiled manual authentication is unchanged.

### Transient GitHub failures

Safe GitHub reads, including role credential checks, issue and pull request
reads, exact-commit fetches, and `ls-remote` publication read-back, make at most
three attempts. Transient network failures, request timeouts, rate limits, and
temporary server failures use 250 ms then 500 ms backoff inside the verb.
Rejected credentials, forbidden access other than rate limits, missing resources,
malformed responses, and local Git failures are not retried. Nested read helpers
do not multiply the per-request attempt bound.

Every verb's JSON outcome includes `retries.count` and `retries.attempts`.
The count is the number of retries, excluding initial calls; each attempt records
the operation, next attempt number, backoff in milliseconds, and `TRANSIENT` code.
Retry diagnostics never contain request bodies, arguments, or credentials.
Exhausted reads still return `TRANSIENT`; they never become successful or empty
readings.

Mutations are not blindly replayed. Existing mutation read-back and `UNKNOWN`
outcomes remain in force, and retrying a publication read never replays its push.
The supervisor also retries a transient stage at most twice before any worker
has started, re-reading routing and retaining the overall lane deadline. It does
not restart a stage once a worker started, when claim release is unconfirmed,
or when an operator gate blocks the lane. Stage retries appear in the same JSON
retry report and do not bypass durable retry budgets or human gates.
Operator cancellation before a lane starts or during retry backoff returns a
`cancelled` lane report rather than discarding the supervisor's reports. Reports
retain any previous failure and claim-release diagnostics, including for active
lanes when additional issues are queued.

### Legacy strict configuration

Existing configurations without `authProfiles` remain supported:

```yaml
schemaVersion: 1
orchestrator: human-operator
credentials:
  triager:
    actor: triager-bot
    tokenEnv: PIPELINE_TRIAGER_TOKEN
  planner:
    actor: planner-bot
    tokenEnv: PIPELINE_PLANNER_TOKEN
  plan-checker:
    actor: plan-checker-bot
    tokenEnv: PIPELINE_PLAN_CHECKER_TOKEN
  builder:
    actor: builder-bot
    tokenEnv: PIPELINE_BUILDER_TOKEN
  reviewer:
    actor: reviewer-bot
    tokenEnv: PIPELINE_REVIEWER_TOKEN
  ci-healer:
    actor: ci-healer-bot
    tokenEnv: PIPELINE_CI_HEALER_TOKEN
  shipper:
    actor: shipper-bot
    tokenEnv: PIPELINE_SHIPPER_TOKEN
projects:
  - repository: owner/project
    path: /absolute/path/to/project
```

These are example names, not provisioned accounts or secrets.
The project adapter's role allowlists must authorize the corresponding actors.
Each role uses a distinct actor and environment binding, independent from the human operator.
The CLI verifies the actual authenticated login and refuses missing or mismatched credentials.
It does not switch global `gh` authentication.
Scoped GitHub transport refuses effective Git `insteadOf` and `pushInsteadOf` URL rewrites, which could otherwise substitute stored credentials or a different destination.
Remove those rules from the Git configuration used by the supervisor before running authenticated transport.
Optional `operator`, `orchestrator`, `deployer`, and `releaser` credential references serve their explicitly selected command surfaces, not extra autonomous worker roles.
GitHub App installation-token transport is not implemented.

Inject secrets directly into the supervisor through an approved secret provider.
Do not export all role credentials into a general model session, paste them into chat, put values in this YAML, or place values in command arguments.
On macOS, Automic Vault can supply stored keys directly with `av inject +KEY -- command`; inspect names with `av list`, never print values.
Vault provisioning and GitHub account creation remain operator responsibilities.
Automic Vault is unavailable on WSL/Linux.

Copilot must have a persisted service login in its normal `HOME`/`COPILOT_HOME`.
Managed workers strip `COPILOT_GITHUB_TOKEN`, `GH_TOKEN`, and `GITHUB_TOKEN` because those override that login.
The assigned role token reaches deterministic GitHub transport, not Copilot's model-service authentication.

## Running lanes

### Start the orchestrator explicitly

These are three separate operator actions.

### Install the runtime once per user

Install the `agent-pipeline` CLI and the selected runtime integration. Installation only makes the runtime available; it does not inspect a repository or start pipeline work. For Copilot, install the manual-only orchestrator agent with `agent-pipeline integration install --runtime copilot --scope user`.

### Onboard each repository once

From a clean target worktree, use `agent-pipeline onboard inspect`, obtain human approval for its proposal, then initialize and validate the adapter. A repository without a valid `.agent-pipeline.yml` is not onboarded.

### Start the orchestrator for each pipeline session

Change to an onboarded target worktree and explicitly select the orchestrator:

```bash
claude --agent agent-pipeline:orchestrator
```

For Copilot interactive use, start Copilot and select the installed agent:

```text
copilot --effort high
/agent
```

Then select `agent-pipeline-orchestrator`. For non-interactive Copilot use, the tool permission is required:

```bash
copilot --agent agent-pipeline-orchestrator --effort high --allow-all-tools \
  --prompt "show me the pipeline state"
```

Starting Claude or Copilot normally remains an ordinary session outside Agent Pipeline. It does not inspect repository state or dispatch work. A later orchestrator session reconstructs shared workflow state from GitHub and deterministic `agent-pipeline` CLI state; it does not depend on memory from an earlier chat.

### Task-aware model and effort selection

Efficiency instructions are injected into every managed worker even when runtime custom instructions are disabled.
The operator-facing orchestrator chooses by task complexity, not by a blanket rule that research or implementation is always cheap.
For substantial bounded discovery, implementation, debugging, and tests, use GPT-5.6 Terra, Claude Sonnet 5, or an equivalent capable model with high reasoning.
For ambiguous, complex, architectural, security, safety, or irreversible work, use GPT-5.6 Sol, Claude Opus 5, or an equivalent flagship with high reasoning.
Gemini Flash models are refused for managed workers.
Use deterministic scripts instead of a weaker model for mechanical inventories, links, citation checks, and formatting.
Workers remain nonrecursive and report capability limitations rather than launching more agents or weakening required checks.

Without user overrides, managed Claude workers select the `sonnet` alias at high effort and managed Copilot workers select `gpt-5.6-terra` at high effort.
The Claude alias follows the account provider's current Sonnet mapping.
Complexity cannot be inferred safely from role alone, so complex tasks require the orchestrator to choose or override a flagship explicitly.
An unavailable default or override fails explicitly; the pipeline does not silently fall back to Gemini Flash.

User configuration can pin each runtime's defaults and override them per role:

```yaml
runtimePolicy:
  claude:
    defaults: { model: sonnet, effort: high }
    roles:
      planner: { model: opus, effort: high }
      plan-checker: { model: opus, effort: high }
      reviewer: { model: sonnet, effort: high }
  copilot:
    defaults: { model: gpt-5.6-terra, effort: high }
    roles:
      planner: { model: gpt-5.6-sol, effort: high }
      plan-checker: { model: gpt-5.6-sol, effort: high }
```

This is an example escalation policy, not a universal price ranking.
Use model identifiers available to the selected runtime account.
An omitted model or effort inherits the managed capable-model floor.
Configured and task-specific effort accepts `high`, `xhigh`, or `max`; lower reasoning levels are refused for managed workers.
The pipeline does not guess availability, silently substitute models, or change global runtime settings.
Precedence is runtime defaults, role policy, then an explicit single-stage override:

```bash
agent-pipeline agent run --role builder --issue 12 --runtime claude --model opus --effort high
```

Use overrides to escalate complex work instead of making every stage expensive.
`operate run` applies the configured per-role policy automatically; it deliberately has no one-model-for-all-stages override.
Worker reports include the requested `modelSelection`, not a claim that the provider served that exact model.
Unsupported model/effort combinations fail through the runtime rather than triggering a hidden fallback.

### Prompt caching and honest measurement

The installed runtime controls provider prompt caching, not Agent Pipeline.
Claude Code [manages prompt caching automatically](https://code.claude.com/docs/en/prompt-caching).
Model switches, changed tools, different working directories, TTL expiry, and provider behavior can prevent reuse.
The pipeline puts stable efficiency instructions and the canonical role brief before issue IDs, paths, and lane nonces.
This makes the pipeline-controlled prefix stable; it does not guarantee reuse across isolated worker processes or control the harness's system prefix and cache breakpoints.
No shared transcripts, persisted reviewer memory, cache service, or synthetic cache-control flag is added.

When the runtime reports them, worker usage preserves `inputTokens`, `outputTokens`, `cacheReadInputTokens`, `cacheCreationInputTokens`, and `reportedCostUsd` separately.
Absent fields mean unknown, never zero.
Copilot's raw usage report remains available through `reportFile`.
The runtime's `session.usage_record` events in the complete retained JSONL output
provide `totalNanoAiu`: 1 AI credit is 1e9 nano AIU. Each stage records
`aiCredits` as `{state: "present", value: ...}`, `{state: "absent", reason: ...}`,
or `{state: "unreadable", reason: ...}` on GitHub. Only present billed credits
contribute to the lane's known sum; premium requests, tokens, and USD estimates
are never converted into billed credits.
`status` and `board` report the cap and incomplete totals with unknown-stage
counts. `spendLimits.laneAiCredits` defaults to 2,000; 80% warns and 100% routes
to `spend-cap-reached`, parking the supervisor as `needs-operator` between stages.
Unknown costs do not themselves stop work or justify an under-budget claim.
Optional `spendLimits.builderAiCredits` and `reviewerAiCredits` supply Copilot
worker limits (at least 30) to both launch commands; `--max-ai-credits` overrides
them, without changing the lane cap. See [the operator manual](../../OPERATOR.md#lane-spend-and-worker-limits).
Do not sum cache fields into input totals without the provider's accounting definition, or equate a runtime cost estimate with the invoice.
Compare completed tasks with equivalent scope and quality using actual usage and billing before claiming savings.
Prompt size reductions, lower effort, and configured cheaper models alone prove no numerical savings.

Model/effort flags were checked against installed Claude Code 2.1.266 and Copilot CLI 1.0.83 help.
Claude's current [model configuration](https://code.claude.com/docs/en/model-config) and [cost documentation](https://code.claude.com/docs/en/costs) describe provider-dependent aliases and runtime cost-estimate limits.
Both CLIs expose model and effort selection; neither is given an invented application cache-control flag.

From the target repository, with the required credentials injected:

```bash
agent-pipeline operate run --issue 12 --issue 34 --runtime claude --concurrency 2
agent-pipeline operate run --issue 12 --runtime copilot --dry-run
agent-pipeline agent run --role reviewer --pr 56 --runtime copilot
```

Concurrency defaults to one and is capped at eight.
The supervisor also bounds steps and execution time; command help documents the exact limits.
`agent run` uses the same worktree and claim machinery but executes only the requested role stage when current routing permits it.
A requested stage cannot satisfy a human gate or change another role's authority.
Single-stage reports separate `execution` from `delivery` (`not-asserted`, `committed`, or `pull-request`) and retain the GitHub read-back under `observation`.
For a completed builder stage, `agent run` fails with `COMMAND_FAILED` when it finds neither a new commit on the lane branch nor a new or updated pull request head.
This includes edit-only stages: retained worktree edits are not a successful delivery, but remain available for a subsequent managed continuation.
A newly observed pull request, a changed head on an existing pull request, or a new lane commit preserves the successful result, provided execution and read-back otherwise succeed.
An existing pull request whose head is unchanged does not establish delivery; the supervisor compares the read-back with the route immediately before the worker ran.
Its result includes the worker record under `data.observation.workers`. Worker stdout and stderr stream to private stage-directory files (`runtime-stdout.jsonl` and `runtime-stderr.log`), without an in-memory event-stream size limit. Known credential strings are redacted while streaming, including across chunk boundaries.
Each launched worker records `outputFile`, a local `runtime-output.json` manifest with `stdoutFile` and `stderrFile` paths and at most the last 64 KiB of each stream in `stdout` and `stderr`. If process supervision fails, the manifest still links the raw files; its tails may be empty.
When a builder reports no change, inspect those tails and then the raw files for the worker's final message and diagnostics; `execution: "completed"` only means the runtime process finished.
Stopped workers report `failure` and a structured `stopReason` containing `code`, `message`, and available diagnostics under `data`; the lane observation also exposes that reason as `error`.
Timeouts (`TIMEOUT`, with `timeoutMs`), cancellation (`CANCELLED`), and terminating signals (`SIGNAL`) remain distinct. The worker timeout and Copilot AI credit limit are unchanged.
Managed Copilot workers set `COPILOT_TASK_WAIT_TIMEOUT_SECONDS` to the longest trusted adapter verification or worktree setup timeout plus 60 seconds, with a 600-second floor and a cap at the worker timeout (rounded down to whole seconds). A valid positive integer operator setting can raise this wait, but cannot lower the automatic minimum or exceed the worker cap. No other worker environment setting is added.
Builder timeouts and required reading use the live default-branch policy, including on repair pull requests; reviewer workers remain bound to the pull request's recorded base policy. Both reject a pull request that no longer targets the live default branch.
Builder prompts include the longest verification command timeout and require waiting for `verify commands` to finish, continuing on the same command when the shell's initial wait is capped. A Copilot `background_task_wait_timeout` warning in either full output stream fails the stage with `COMMAND_FAILED` and `stopReason.data.reason: "BACKGROUND_TASK_PENDING"`, even after a zero exit and a local commit; delivery remains `not-asserted`.
Runtime timeouts and missing runtimes are recorded as `machinery-failed` stages and count against the machinery budget, not the repair budget; timeout stop reasons and retained output remain available.
Size-limited, buffered commands still stop on overflow with `OUTPUT_LIMIT` (exit code 33), including `maxOutputBytes` and the observed `outputBytes`. `agent run` preserves this code and diagnostics rather than returning an unexplained `COMMAND_FAILED`.
The output files are readable only by their owner, and their contents are never posted to GitHub automatically because they can contain local paths.
Only builders edit source files; CI healers request policy-approved transient retries and return code failures to builders.
Builders use `build sync` to merge an advanced trusted base into their clean, claimed non-default branch without rewriting history.
Conflicting merges stop after a guarded rollback of that merge attempt; successful synchronization requires fresh evidence.

### Policy used by repair lanes

GitHub refreshes a pull request's recorded base SHA only when its head branch is pushed, so that base can lag behind the default branch.
Builder verbs always use the live default-branch policy, including when they receive `--pr` for a repair lane.
This covers `claim acquire`, `claim renew`, `claim release`, `claim status`, `build sync`, `build prepare`, `build commit`, `build push`, and `verify commands`.
With `--pr`, these verbs also require that the pull request targets the live default branch, and `build sync` and `build prepare` check that it is the claimed issue branch's open pull request.
A repair claim therefore stays visible to every builder verb before and after the push that refreshes the recorded base, even when `.agent-pipeline.yml` changed on the default branch.
`build prepare` reads `reviewVerdicts` under the pull request's recorded base policy, because reviewers judged the pull request under that policy.
`verify write`, the reviewer verbs, and the shipper keep binding to the pull request's recorded base policy.
After a builder syncs and pushes, the recorded base matches the policy behind the new evidence.
If the default branch moves again before the push, `verify write` refuses the evidence, and the builder syncs again.

### Formatting and verification repair

The trusted adapter can declare a top-level formatter independently of verification:

```yaml
formatOnCommit:
  run: [pnpm, exec, prettier, --write, --ignore-unknown]
  timeoutSeconds: 120
```

`run` is a nonempty argv array, not a shell command. `timeoutSeconds` is a positive integer up to 86400 and defaults to 900.
`build commit` appends only the explicit, existing `--paths` files, prefixed with `./` so filenames cannot become options.
Deleted files are not formatter inputs; a deletion-only commit skips formatting.
Symlinks and directories are refused as formatter targets.
The formatter runs in the lane worktree with the same restricted environment as verification, before any staging.
The commit outcome reports `format.state`, the executed `argv`, and the listed files `rewritten`.
Without a declaration, commits behave as before and report `format.state: not-configured`.

A failed or timed-out formatter refuses the commit with bounded stdout/stderr tails and an output digest.
Before/after file metadata and Git scope checks refuse out-of-scope changes, including ignored worktree files; no automatic cleanup or rollback discards those writes.
These checks are not an OS sandbox and do not authorize the formatter to touch Git-owned state or files outside the worktree.
Formatters must accept explicit file arguments without broadening them into a repository-wide operation.
Formatting is not a verification command and never substitutes for the required checks.

After every successful `build commit`, including a verification repair, builders run `build prepare` again with the same issue, lane nonce, and optional repair PR before `verify commands`.
Preparation reruns the trusted `worktreeSetup` command when the committed inputs matching `worktreeSetup.paths` changed; matching setup can still be reused.
This also applies after committing a dirty continuation: the supervisor's earlier preparation does not cover newly committed setup inputs.
Verification remains blocked if setup is stale for the current head, and the outcome names the scoped `agent-pipeline build prepare` command.
That diagnostic does not authorize recovery from `BLOCKED`: builders prepare proactively and keep the existing stop rules.

Builders may make at most three verification attempts per stage, including the first.
Only a well-formed `verify commands` failure with `COMMAND_FAILED` and command diagnostics permits a contract-scoped fix, guarded commit, and re-verification.
Failed attempts produce no usable evidence, and fresh successful evidence is required before publication.
An unfixable or out-of-contract cause, exhausted attempts, formatter failure, lost claim, moved head, policy change, malformed outcome, or any other nonzero CLI result stops the stage.

The JSON report retains separate completed, parked, and dry-run lane outcomes.
A successful report does not mean every issue merged.
Pending CI, queued merge, human approval, missing credentials, no progress, exhausted bounds, and failed workers remain explicit.
One lane's failure does not cancel independent lanes.

For a pilot explicitly stopping before merge, invoke one bounded `agent run` stage at a time and inspect `operate next-state` between stages.
Run the builder and then an independent reviewer only when routing permits them.
Never invoke the shipper or a full `operate run` delivery scan for that pilot.
Stop and report the actual blocker if service authentication, repository policy, or a human gate prevents progress.

For interrupted local execution:

```bash
agent-pipeline operate inspect
agent-pipeline operate recover --issue 12
```

Inspection does not dispatch, rerun, or merge.
Recovery is explicit and refuses ambiguous or still-active ownership.
Local metadata assists resumption but cannot prove a GitHub claim or authorize a merge.
These commands do not notify anyone; the sweep below does.

### Base-merge conflicts

`build sync --keep-conflicts` leaves a conflicting trusted-base merge in the worktree instead of rolling it back, and its `BLOCKED` outcome lists the conflicted paths.
Resolve those paths in place; staging them is optional.
Then run `build sync --continue` with the same `--issue`, `--lane-nonce`, and optional `--pr`.
It refuses leftover conflict markers, untracked files, unstaged edits, and any change outside the paths that Git reports as conflicted when it recomputes the same merge.
It commits the merge with the builder identity, so the ship gate does not count whoever resolved the conflict as a contributor.
The merge commit message lists the resolved paths and keeps the sync marker, and the pull request diff shows the resolution to the independent reviewer.
If the trusted base moved while the merge was kept, `--continue` reports `STALE`; run `git merge --abort` and synchronize again.
Fresh verification evidence is required after the merge.

`build push` refuses to publish a commit after the trusted base whose author or committer email is not the builder's GitHub noreply address.
The ship gate removes commit authors from the eligible human approvers, and `build push` never rewrites history, so such a branch could not ship.

If `git push` fails, `build push` reports the push's exit code and credential-redacted stderr without running `ls-remote`.
A rejection for a missing `workflow` scope explicitly identifies that permission and lists the workflow files changed from the trusted base.
The pushing credential is not changed or retried automatically.
A timed-out push reports `UNKNOWN`; a successful push still requires `ls-remote` to confirm the exact remote head.

### Recovering an unshippable pull request

A human approver can park an in-flight issue with `triage approve --issue <n> --state parked`.
This works from `claimed`, `planned`, `building`, `review`, `repair`, `ci-healing`, and `ready-to-ship`.
The verb checks the `humanApprovers` list, and GitHub records the label change and the approver's login in the issue timeline.
To rebuild such an issue on a fresh branch:

1. Close the unshippable pull request, because the board links an issue to any open pull request that declares it closes the issue.
2. Park the issue, then return it with `triage approve --issue <n> --state ready-for-agent`.
3. Let the old lane claim expire or release it.
4. Remove the old managed worktree with `git worktree remove`, and delete its record `.git/agent-pipeline/lanes/<n>.json`, so the next managed lane creates a new branch.

### Sweeping for stranded lanes

`agent-pipeline sweep` reads every registered project, or only `--project OWNER/NAME`, and reports two kinds of stranded lane:

- An in-flight or available lane whose latest claim lapsed and that has no live claim.
- A parked lane whose latest label event for `status:parked` or the configured parked alias is at least `sweep.parkedAfterDays` days old (default 7), or `--parked-days N` for one run.

A parked lane with no label event for `status:parked` or the configured parked alias is reported without `parkedSince` rather than treated as fresh.
The sweep reports and never acts: it does not merge, rerun, dispatch, relabel, or comment.

Its only write is a local record of strandings it has announced.
The record lives at `$AGENT_PIPELINE_STATE_HOME/sweep.json`, else `$XDG_STATE_HOME/agent-pipeline/sweep.json`, else `~/.local/state/agent-pipeline/sweep.json`.
`data.announcements` lists strandings no earlier run reported.
`data.stranded` lists every current stranding with the time it was first announced.
A lane that recovers is dropped from the record, so a later claim lapse or a later parking is announced again.
A project the sweep cannot read appears under `data.unreachable` on every run and is never reported as clean.
Its earlier announcements stay recorded, so they are not repeated once it is readable again.
Two sweeps that run at once take turns updating the record through a lock file beside it, so each stranding is announced once.
A lock left by a process that no longer exists is removed.
Only one sweep may remove a given abandoned lock, and it first checks that the lock has not been replaced, so a sweep never removes another sweep's live lock.
A lock held for more than 15 seconds fails the sweep with a retryable `CONFLICT` whose data carries the sweep report, unrecorded, as a dry run would return it.
`--dry-run` reports without recording.
Managed role workers cannot run the sweep, because a worker's sweep would mark strandings announced before the operator saw them.

The command is not a daemon.
Schedule it under the operator's own GitHub CLI login.
A project whose auth profile reads its token from an environment variable needs that variable in the scheduled job too; without it, the sweep reports the project as unreachable.
This wrapper prints only when there is a new stranding or an unreadable project, so a cron mail or log stays quiet otherwise.
Set `PATH` to wherever `agent-pipeline`, `gh`, and `jq` are installed, because cron and launchd start with a minimal one:

```sh
#!/bin/sh
PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"
out=$(agent-pipeline sweep) || { printf '%s\n' "$out"; exit 1; }
printf '%s\n' "$out" |
  jq -e '.data.announcements + .data.unreachable | length > 0' >/dev/null &&
  printf '%s\n' "$out"
exit 0
```

With cron, run it hourly:

```text
0 * * * * $HOME/bin/agent-pipeline-sweep
```

On macOS, a LaunchAgent at `~/Library/LaunchAgents/net.agent-pipeline.sweep.plist` runs it hourly and appends to a log:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>net.agent-pipeline.sweep</string>
  <key>ProgramArguments</key>
  <array>
    <string>/Users/you/bin/agent-pipeline-sweep</string>
  </array>
  <key>StartInterval</key>
  <integer>3600</integer>
  <key>StandardOutPath</key>
  <string>/Users/you/Library/Logs/agent-pipeline-sweep.log</string>
  <key>StandardErrorPath</key>
  <string>/Users/you/Library/Logs/agent-pipeline-sweep.log</string>
</dict>
</plist>
```

Load it with `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/net.agent-pipeline.sweep.plist`.

## Installing integrations

Installation is opt-in:

```bash
agent-pipeline integration install --runtime copilot --scope user --dry-run
agent-pipeline integration install --runtime copilot --scope user
agent-pipeline integration install --runtime claude --scope user --dry-run
```

The installer manages its own files and refuses unrelated or modified destinations.
Repeated installation preserves unrelated configuration and can repair a moved executable path.
User integrations do not install session-start context.
Starting Claude or Copilot never makes the current session a pipeline session, never inspects repository state, and never requires a Git remote.
Pipeline behavior begins only when the operator explicitly invokes an Agent Pipeline skill, orchestrator, or CLI command.
This remains true inside an onboarded repository, so simple questions and unrelated tasks stay ordinary sessions.
Managed runtime assets resolve from the installed CLI distribution, never from the target repository's imitation plugin or `AGENTS.md`.
Each stage pins `agent-pipeline` to the supervisor's exact CLI executable rather than an older global installation.
Project-scope installations require explicit selection.
Ordinary CLI commands do not install hooks or edit global configuration.

The existing Claude delivery plugin supplies user-facing skills.
Managed execution supplies its own trusted worker hooks; do not install duplicate policy hooks manually.
Unsupported or untrusted repository hook configuration causes a managed Copilot launch to stop rather than load PR-controlled executable hooks.

## Trust and measurement limits

Managed tool policy restricts commands and filesystem paths, including patch moves and symlink escapes.
The CLI independently applies role and lane argument restrictions.
Workers cannot use nested agents, detached shell commands, raw Git/GitHub commands, or launcher skills as permission bypasses.

These controls are not an operating-system sandbox.
Hook timeouts can fail open, local files remain writable by the OS user, and declared verification commands execute repository code.
Local Git operations receive no role token, but authenticated transport hooks can inherit transport credentials.
Use least-privilege identities, trustworthy hooks, an appropriate isolated execution environment, and independent GitHub protections for unattended work on untrusted code.

Review instructions load only the selected rubric, and both tiers retain the issue contract and deviations.
Runtime usage is reported only when the runtime supplies it.
Missing or unreadable telemetry is not zero usage, and rubric size alone does not prove a per-PR cost saving.

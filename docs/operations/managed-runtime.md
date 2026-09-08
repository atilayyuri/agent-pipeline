# Managed runtime operations

## Setup and authority

Managed execution supports Claude and Copilot.
It is an explicit, bounded CLI invocation, not a daemon.
The deterministic supervisor owns lane routing, worktrees, claims, heartbeats, cancellation, and GitHub read-back.
Workers receive one role and no previous worker transcript.
Plan proposals awaiting human approval and checked epics awaiting explicit child-issue materialization remain visibly operator-owned on the board.
Materializing child issues and epic assembly are not implemented by this runtime.

Configure credential references in `~/.config/agent-pipeline/config.yml`:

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
Each role uses a distinct actor and environment binding, independent from the human orchestrator.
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
Single-stage reports separate `execution` from `delivery: "not-asserted"` and retain the GitHub read-back under `observation`.
Only builders edit source files; CI healers request policy-approved transient retries and return code failures to builders.
Builders use `build sync` to merge an advanced trusted base into their clean, claimed non-default branch without rewriting history.
Conflicting merges stop after a guarded rollback of that merge attempt; successful synchronization requires fresh evidence.

The JSON report retains separate completed, parked, and dry-run lane outcomes.
A successful report does not mean every issue merged.
Pending CI, queued merge, human approval, missing credentials, no progress, exhausted bounds, and failed workers remain explicit.
One lane's failure does not cancel independent lanes.

For interrupted local execution:

```bash
agent-pipeline operate inspect
agent-pipeline operate recover --issue 12
```

Inspection does not dispatch, rerun, or merge.
Recovery is explicit and refuses ambiguous or still-active ownership.
Local metadata assists resumption but cannot prove a GitHub claim or authorize a merge.
These commands do not implement scheduled cross-project notifications or durable announcement deduplication.

## Installing integrations

Installation is opt-in:

```bash
agent-pipeline integration install --runtime copilot --scope user --dry-run
agent-pipeline integration install --runtime copilot --scope user
agent-pipeline integration install --runtime claude --scope user --dry-run
```

The installer manages its own files and refuses unrelated or modified destinations.
Repeated installation preserves unrelated configuration and can repair a moved executable path.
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

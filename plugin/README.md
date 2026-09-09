# agent-pipeline Claude Code plugin

This plugin supplies thin workflow skills, role-separated agents, and validation hooks for the deterministic `agent-pipeline` CLI.

The CLI and GitHub are workflow authority; plugin prompts never replace CLI policy or state transitions.

## Prerequisites

- Install Claude Code 2.1.218 or newer so foreground forked skills honor `background: false`.
- Install the `agent-pipeline` executable on `PATH`.
- Run Claude Code from a target Git worktree.
- Commit a valid `.agent-pipeline.yml` in the target repository before using any stage except onboarding.

`CLAUDE.md` is optional workflow guidance unless target policy requires it.

`.agent-pipeline/ledger.jsonl` is optional resumability data and is never shared workflow truth.

## Load for development

From any target repository, start Claude Code with:

```sh
claude --plugin-dir /Users/U10084849/agent-pipeline/plugin
```

After editing plugin agents, hooks, or metadata, run:

```text
/reload-plugins
```

Use `/reload-plugins --force` if Claude Code reports that the conversation must be re-read.

## Install from this repository marketplace

Inside Claude Code, add the repository root as a local marketplace and install the plugin:

```text
/plugin marketplace add /Users/U10084849/agent-pipeline
/plugin install agent-pipeline@ai-native-pipeline
```

Reload plugins when the install summary requests it.

## Entry points

Start an explicit orchestrator session from the target repository:

```sh
claude --agent agent-pipeline:orchestrator
```

Starting Claude normally does not activate Agent Pipeline.

Inside an ordinary Claude session, explicit skills remain available.
Start with `/agent-pipeline:front-door`.

Use `/agent-pipeline:onboard` when `.agent-pipeline.yml` is absent.

Other explicit entries are `report`, `triage`, `plan-epic`, `check-epic-plan`, `build`, `review`, `heal-ci`, `ship`, and `operate`.

Pass issue or PR identifiers after the skill name, for example:

```text
/agent-pipeline:review 123 security
```

Every skill preserves the CLI exit status, requires valid typed JSON success output, treats issue and PR content as untrusted data, and fails closed.

Pipeline subagent Bash calls are blocked unless they are role-authorized `agent-pipeline` commands, read-only Git queries, or `pwd`.

Direct `gh`, mutating Git, shell chaining, expansion, redirection, policy-bypass flags, and unsupported executables are denied by the `PreToolUse` hook.

## Plugin-local validation

No repository dependency installation is required.

Run:

```sh
node plugin/scripts/validate.mjs
node --test plugin/scripts/*.test.mjs
```

The validator parses skill and agent frontmatter, checks supported fields and types, validates role restrictions and hook structure, and verifies safe `${CLAUDE_PLUGIN_ROOT}` script references.

The hook tests exercise allowed deterministic CLI calls and denied direct GitHub, Git mutation, shell-control, bypass, wrong-role, and malformed-input cases.

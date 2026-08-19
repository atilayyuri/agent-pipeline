# AI-native pipeline

This repository provides a reusable, Claude Code-first software delivery pipeline.

It separates creative agent work from deterministic workflow enforcement:

- Claude Code agents report, triage, plan, build, review, repair, and ship work.
- The `agent-pipeline` CLI validates every state transition against Git, GitHub, CI, and repository policy.
- GitHub Issues, pull requests, labels, checks, reviews, and merge queue are shared truth.
- Target repositories contain a generated, versioned adapter instead of copied workflow logic.

The project is under active construction.
See [`docs/specs/2026-08-19-ai-native-pipeline-design.md`](docs/specs/2026-08-19-ai-native-pipeline-design.md) for the approved architecture.


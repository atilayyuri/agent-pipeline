---
id: 0011
title: Conversational orchestrator and repository-bound authentication profiles
status: accepted
date: 2026-09-09
tags: [runtime, credentials, orchestration]
---

# 0011 - Conversational orchestrator and repository-bound authentication profiles

**What this decides:** The human operator converses with an orchestrator above the deterministic supervisor, and explicitly binds each repository to its authentication policy.

## Context

Version 0.2.0 removed the conversational entry point and required distinct GitHub accounts for every managed role.
The operator needs both personal projects and organization repositories without automatically requiring seven bot accounts.
The authorized follow-up records the operator's ruling in [issue 13](https://github.com/atilayyuri/agent-pipeline/issues/13#issuecomment-5599384993).
That delegated record is not a native GitHub human review or release authorization.

## Decision

The orchestrator is a conversational interface for the operator.
It launches fresh worker processes through the deterministic supervisor, never through recursive agent dispatch.
Workers retain isolated contexts and do not receive sibling transcripts.
Own memory means isolated context, not persistent memory.

Projects explicitly bind to named authentication profiles.
A shared-login profile pins an expected actor and selects either that account's existing GitHub CLI login or an explicit token environment reference.
A strict profile retains distinct role actors and credentials.
Once profiles are configured, an unbound repository fails closed without legacy or ambient fallback.
Personal or organization ownership does not select a mode automatically, and the CLI never switches the active GitHub account.
Legacy configurations remain supported.

Trusted repository policy must explicitly opt into shared-login.
Strict mode remains the default and user configuration cannot weaken it.
Shared-login build, review, and plan evidence carries role and fresh worker run attribution; reviewing the builder's own run is refused.
Run identities and local command ACLs are workflow attribution, not credential or security separation.
They cannot satisfy GitHub's native distinct-author review requirement.
Human gates remain outside managed workers, and a pilot requested to stop before merge never launches a shipper.

This amends ADR 0010's distinct-credentials requirement for explicitly opted-in repositories, not its deterministic scheduling decision.

## Consequences

Shared-login makes single-account onboarding possible but deliberately provides weaker isolation than strict role credentials.
The operating-system user can access its own credentials and alter local execution context.
Hosted protection, least privilege, and an appropriate execution boundary remain necessary independent controls.
Repository bindings and expected account checks add configuration but prevent silent personal/organization credential fallback.

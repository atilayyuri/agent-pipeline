---
id: 0005
title: A claim is renewed, and a lapsed claim is a proven negative
status: accepted
date: 2026-09-02
tags: [claims, correctness, bursts]
---

# 0005 — A claim is renewed, and a lapsed claim is a proven negative

**What this decides:** A live claim can be extended with claim renew, and claim status reports lapsed claims separately from an issue nobody claimed.

## Context

A claim carries a window (`claimTtlSeconds`, default 900) and `resolveLiveClaims` filtered out
any claim whose window had closed. Two problems followed from that single filter.

A builder still working had no way to extend its window. Fifteen minutes is shorter than a real
implementation task, so a live builder's claim lapsed while it worked, and the issue then read
as unclaimed to any sibling that looked. Nothing about that depends on volume: it needs only one
build that takes longer than the window, and every build of substance does. Volume decides how
often a second actor is looking when it happens.

Separately, the filter folded two opposite situations into one answer. An issue whose builder
acquired a claim and stopped reporting, and an issue nobody ever picked up, both returned an
empty live set. The first wants someone to find out what happened to the builder; the second
wants a builder. A reader that cannot tell them apart cannot pick either remedy, and after a
burst ends the first case is exactly what is left lying around.

## Decision

**A live claim is renewed, never left to lapse.** `claim renew` re-posts an `acquire` under the
same lane and token nonce with a later window. No new artifact action and no schema change: the
existing fold already treats a later record under one token as superseding the earlier, so
renewal is a use of the format rather than an addition to it. It is granted to `builder` and
`ci-healer`, refuses when no live claim belongs to the caller's actor and lane nonce, and proves
the window actually moved by reading it back.

**A lapsed claim is reported as a proven negative.** `resolveClaimState` returns `live` and
`lapsed` separately, and `claim status` carries both plus an `abandoned` flag that is true when
a claim lapsed and none is live. `resolveLiveClaims` remains as a thin wrapper over `.live`, so
no existing caller changes behaviour.

A lapsed claim is **not** renewable. Renewal extends something that still holds; taking over
work someone else stopped doing is a fresh acquisition, and the refusal says so.

## Consequences

Two builders on one lane stops being reachable through ordinary slowness, which was the only way
it was reachable.

Renewal is a write, so a long build now posts periodic comments on its issue. That is visible
noise on the board, traded for a claim that means what it says.

A renewing builder that dies still lapses, correctly, and now lapses *visibly*. That is what
makes an abandoned lane findable rather than indistinguishable from fresh work.

The default window is unchanged at 900 seconds. Renewal makes the number far less load-bearing
than raising it would have, and a shorter window with renewal detects a dead builder faster than
a longer one without.

Nothing here evicts a claim by inferring death from absence. A lapsed claim is reported, never
retracted on the pipeline's own initiative.

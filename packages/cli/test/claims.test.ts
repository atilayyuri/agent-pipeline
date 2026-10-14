import { describe, expect, it } from "vitest";
import { ClaimRenewalRecordSchema, encodeArtifact } from "../src/artifacts.js";
import { resolveClaimState, resolveLiveClaims } from "../src/claims.js";
import { configDigest } from "../src/config.js";
import type { GitHubComment } from "../src/github.js";
import { testConfig } from "./helpers.js";

const policySha = "a".repeat(40);
const laneOne = "11111111-1111-4111-8111-111111111111";
const laneTwo = "22222222-2222-4222-8222-222222222222";
const tokenOne = "33333333-3333-4333-8333-333333333333";
const tokenTwo = "44444444-4444-4444-8444-444444444444";

function claim(
  actor: string,
  laneNonce: string,
  tokenNonce: string,
  createdAt: string,
  expiresAt: string,
  action: "acquire" | "release" = "acquire",
) {
  const config = testConfig();
  return {
    version: 2 as const,
    kind: "claim" as const,
    action,
    issue: 9,
    actor,
    laneNonce,
    tokenNonce,
    createdAt,
    expiresAt,
    policySha,
    configDigest: configDigest(config),
  };
}

describe("lane claim resolution", () => {
  it("chooses the earliest live trusted marker and ignores untrusted claims", () => {
    const config = testConfig();
    const comments = [
      {
        id: 1,
        author: "attacker",
        createdAt: "2026-08-19T10:00:00.000Z",
        body: "<!-- agent-pipeline:claim:v1\nnot-json\n-->",
      },
      {
        id: 2,
        author: "builder",
        createdAt: "2026-08-19T10:00:01.000Z",
        body: encodeArtifact(
          "claim",
          claim(
            "builder",
            laneOne,
            tokenOne,
            "2026-08-19T10:00:01.000Z",
            "2026-08-19T10:15:01.000Z",
          ),
        ),
      },
      {
        id: 3,
        author: "builder",
        createdAt: "2026-08-19T10:00:02.000Z",
        body: encodeArtifact(
          "claim",
          claim(
            "builder",
            laneTwo,
            tokenTwo,
            "2026-08-19T10:00:02.000Z",
            "2026-08-19T10:15:02.000Z",
          ),
        ),
      },
    ];
    const live = resolveLiveClaims(
      comments,
      9,
      config,
      policySha,
      configDigest(config),
      new Date("2026-08-19T10:01:00.000Z"),
    );
    expect(live.map((entry) => entry.tokenNonce)).toEqual([tokenOne, tokenTwo]);
  });

  it("fails closed on malformed timestamps from a trusted actor", () => {
    const config = testConfig();
    const malformed = encodeArtifact(
      "claim",
      claim(
        "builder",
        laneOne,
        tokenOne,
        "2026-08-19T10:00:00.000Z",
        "2026-08-19T10:15:00.000Z",
      ),
    ).replace("2026-08-19T10:00:00.000Z", "2099-08-19T10:00:00.000Z");
    expect(() =>
      resolveLiveClaims(
        [
          {
            id: 1,
            author: "builder",
            createdAt: "2026-08-19T10:00:00.000Z",
            body: malformed,
          },
        ],
        9,
        config,
        policySha,
        configDigest(config),
        new Date("2026-08-19T10:01:00.000Z"),
      ),
    ).toThrow(/timestamp/);
  });

  it("expires old claims and applies matching release markers", () => {
    const config = testConfig();
    const acquire = claim(
      "builder",
      laneOne,
      tokenOne,
      "2026-08-19T10:00:00.000Z",
      "2026-08-19T10:15:00.000Z",
    );
    const release = claim(
      "builder",
      laneOne,
      tokenOne,
      "2026-08-19T10:01:00.000Z",
      "2026-08-19T10:15:00.000Z",
      "release",
    );
    expect(
      resolveLiveClaims(
        [
          {
            id: 1,
            author: "builder",
            createdAt: acquire.createdAt,
            body: encodeArtifact("claim", acquire),
          },
          {
            id: 2,
            author: "builder",
            createdAt: release.createdAt,
            body: encodeArtifact("claim", release),
          },
        ],
        9,
        config,
        policySha,
        configDigest(config),
        new Date("2026-08-19T10:02:00.000Z"),
      ),
    ).toEqual([]);
    expect(
      resolveLiveClaims(
        [
          {
            id: 1,
            author: "builder",
            createdAt: acquire.createdAt,
            body: encodeArtifact("claim", acquire),
          },
        ],
        9,
        config,
        policySha,
        configDigest(config),
        new Date("2026-08-19T10:16:00.000Z"),
      ),
    ).toEqual([]);
  });

  it("tells an abandoned lane apart from one that was never claimed", () => {
    const config = testConfig();
    const acquire = claim(
      "builder",
      laneOne,
      tokenOne,
      "2026-08-19T10:00:00.000Z",
      "2026-08-19T10:15:00.000Z",
    );
    const comments = [
      {
        id: 1,
        author: "builder",
        createdAt: acquire.createdAt,
        body: encodeArtifact("claim", acquire),
      },
    ];
    const abandoned = resolveClaimState(
      comments,
      9,
      config,
      policySha,
      configDigest(config),
      new Date("2026-08-19T10:16:00.000Z"),
    );
    expect(abandoned.live).toEqual([]);
    expect(abandoned.lapsed.map((entry) => entry.tokenNonce)).toEqual([
      tokenOne,
    ]);

    const untouched = resolveClaimState(
      [],
      9,
      config,
      policySha,
      configDigest(config),
      new Date("2026-08-19T10:16:00.000Z"),
    );
    expect(untouched.live).toEqual([]);
    expect(untouched.lapsed).toEqual([]);
  });

  it("does not report a released claim as lapsed", () => {
    const config = testConfig();
    const acquire = claim(
      "builder",
      laneOne,
      tokenOne,
      "2026-08-19T10:00:00.000Z",
      "2026-08-19T10:15:00.000Z",
    );
    const release = claim(
      "builder",
      laneOne,
      tokenOne,
      "2026-08-19T10:01:00.000Z",
      "2026-08-19T10:15:00.000Z",
      "release",
    );
    const state = resolveClaimState(
      [
        {
          id: 1,
          author: "builder",
          createdAt: acquire.createdAt,
          body: encodeArtifact("claim", acquire),
        },
        {
          id: 2,
          author: "builder",
          createdAt: release.createdAt,
          body: encodeArtifact("claim", release),
        },
      ],
      9,
      config,
      policySha,
      configDigest(config),
      new Date("2026-08-19T10:16:00.000Z"),
    );
    expect(state.live).toEqual([]);
    expect(state.lapsed).toEqual([]);
  });

  it("treats a re-posted acquire under the same token as a renewal", () => {
    const config = testConfig();
    const first = claim(
      "builder",
      laneOne,
      tokenOne,
      "2026-08-19T10:00:00.000Z",
      "2026-08-19T10:15:00.000Z",
    );
    const renewal = claim(
      "builder",
      laneOne,
      tokenOne,
      "2026-08-19T10:14:00.000Z",
      "2026-08-19T10:29:00.000Z",
    );
    const live = resolveLiveClaims(
      [
        {
          id: 1,
          author: "builder",
          createdAt: first.createdAt,
          body: encodeArtifact("claim", first),
        },
        {
          id: 2,
          author: "builder",
          createdAt: renewal.createdAt,
          body: encodeArtifact("claim", renewal),
        },
      ],
      9,
      config,
      policySha,
      configDigest(config),
      // Past the first window, inside the renewed one.
      new Date("2026-08-19T10:20:00.000Z"),
    );
    expect(live).toHaveLength(1);
    expect(live[0]!.tokenNonce).toBe(tokenOne);
    expect(live[0]!.expiresAt).toBe("2026-08-19T10:29:00.000Z");
  });

  it("preserves an active claim across base advancement only when canonical policy is unchanged", () => {
    const config = testConfig();
    const record = claim(
      "builder",
      laneOne,
      tokenOne,
      "2026-08-19T10:00:00.000Z",
      "2026-08-19T10:15:00.000Z",
    );
    const comments = [
      {
        id: 1,
        author: "builder",
        createdAt: record.createdAt,
        body: encodeArtifact("claim", record),
      },
    ];
    expect(
      resolveLiveClaims(
        comments,
        9,
        config,
        "c".repeat(40),
        configDigest(config),
        new Date("2026-08-19T10:05:00.000Z"),
      ),
    ).toHaveLength(1);
    expect(
      resolveLiveClaims(
        comments,
        9,
        config,
        "c".repeat(40),
        "d".repeat(64),
        new Date("2026-08-19T10:05:00.000Z"),
      ),
    ).toHaveLength(0);
  });

  it("rejects a trusted actor attempting to release another lane", () => {
    const config = testConfig({
      roles: {
        ...testConfig().roles,
        builders: ["builder", "builder-2"],
      },
    });
    const acquire = {
      ...claim(
        "builder",
        laneOne,
        tokenOne,
        "2026-08-19T10:00:00.000Z",
        "2026-08-19T10:15:00.000Z",
      ),
      configDigest: configDigest(config),
    };
    const forgedRelease = {
      ...claim(
        "builder-2",
        laneTwo,
        tokenOne,
        "2026-08-19T10:01:00.000Z",
        "2026-08-19T10:15:00.000Z",
        "release",
      ),
      configDigest: configDigest(config),
    };
    expect(() =>
      resolveLiveClaims(
        [
          {
            id: 1,
            author: "builder",
            createdAt: acquire.createdAt,
            body: encodeArtifact("claim", acquire),
          },
          {
            id: 2,
            author: "builder-2",
            createdAt: forgedRelease.createdAt,
            body: encodeArtifact("claim", forgedRelease),
          },
        ],
        9,
        config,
        policySha,
        configDigest(config),
        new Date("2026-08-19T10:02:00.000Z"),
      ),
    ).toThrow(/another lane/);
  });

  function heartbeat() {
    return ClaimRenewalRecordSchema.parse({
      ...claim(
        "builder",
        laneOne,
        tokenOne,
        "2026-08-19T10:01:00.000Z",
        "2026-08-19T10:29:00.000Z",
      ),
      version: 3,
      action: "renew",
      acquisitionCommentId: 1,
      renewedAt: "2026-08-19T10:14:00.000Z",
      previousExpiresAt: "2026-08-19T10:16:00.000Z",
      renewalCount: 2,
    });
  }

  function compactComments(): GitHubComment[] {
    return [
      {
        id: 1,
        author: "builder",
        createdAt: "2026-08-19T10:00:00.000Z",
        body: encodeArtifact(
          "claim",
          claim(
            "builder",
            laneOne,
            tokenOne,
            "2026-08-19T10:00:00.000Z",
            "2026-08-19T10:15:00.000Z",
          ),
        ),
      },
      {
        id: 2,
        author: "builder",
        createdAt: "2026-08-19T10:01:00.000Z",
        updatedAt: "2026-08-19T10:14:00.000Z",
        body: encodeArtifact("claim", heartbeat()),
      },
    ];
  }

  function resolve(
    comments: GitHubComment[],
    now = "2026-08-19T10:20:00.000Z",
  ) {
    const config = testConfig();
    return resolveClaimState(
      comments,
      9,
      config,
      policySha,
      configDigest(config),
      new Date(now),
    );
  }

  it("uses the latest heartbeat time without changing acquisition priority", () => {
    const comments = compactComments();
    comments.push({
      id: 3,
      author: "builder",
      createdAt: "2026-08-19T10:10:00.000Z",
      body: encodeArtifact(
        "claim",
        claim(
          "builder",
          laneTwo,
          tokenTwo,
          "2026-08-19T10:10:00.000Z",
          "2026-08-19T10:25:00.000Z",
        ),
      ),
    });
    expect(resolve(comments).live).toMatchObject([
      {
        tokenNonce: tokenOne,
        commentId: 1,
        renewalCommentId: 2,
        renewalCount: 2,
        expiresAt: "2026-08-19T10:29:00.000Z",
      },
      { tokenNonce: tokenTwo, commentId: 3 },
    ]);
    const lapsed = resolve(compactComments(), "2026-08-19T10:29:00.000Z");
    expect(lapsed.live).toEqual([]);
    expect(lapsed.lapsed).toMatchObject([{ tokenNonce: tokenOne }]);
    expect(lapsed.released).toEqual([]);
  });

  it("preserves renewal when allowed client clock skew precedes GitHub acquisition time", () => {
    const comments = compactComments();
    comments[0]!.createdAt = "2026-08-19T10:00:01.000Z";
    comments[1]!.createdAt = "2026-08-19T10:00:02.000Z";
    comments[1]!.updatedAt = comments[1]!.createdAt;
    comments[1]!.body = encodeArtifact("claim", {
      ...heartbeat(),
      createdAt: "2026-08-19T10:00:00.500Z",
      renewedAt: "2026-08-19T10:00:00.500Z",
      previousExpiresAt: "2026-08-19T10:15:00.000Z",
      expiresAt: "2026-08-19T10:15:00.500Z",
      renewalCount: 1,
    });
    expect(resolve(comments, "2026-08-19T10:01:00.000Z").live).toMatchObject([
      {
        commentId: 1,
        renewalCommentId: 2,
        expiresAt: "2026-08-19T10:15:00.500Z",
      },
    ]);
  });

  it("fails closed if an append-only writer overwrites the compact renewal window", () => {
    const comments = compactComments();
    comments.push({
      id: 3,
      author: "builder",
      createdAt: "2026-08-19T10:15:00.000Z",
      body: encodeArtifact(
        "claim",
        claim(
          "builder",
          laneOne,
          tokenOne,
          "2026-08-19T10:15:00.000Z",
          "2026-08-19T10:30:00.000Z",
        ),
      ),
    });
    expect(() => resolve(comments)).toThrow(/later acquisition window/);
  });

  it("keeps release terminal even when a mutable heartbeat finishes later", () => {
    const comments = compactComments();
    comments.push({
      id: 3,
      author: "builder",
      createdAt: "2026-08-19T10:12:00.000Z",
      body: encodeArtifact(
        "claim",
        claim(
          "builder",
          laneOne,
          tokenOne,
          "2026-08-19T10:12:00.000Z",
          "2026-08-19T10:16:00.000Z",
          "release",
        ),
      ),
    });
    const state = resolve(comments);
    expect(state.live).toEqual([]);
    expect(state.lapsed).toEqual([]);
    expect(state.released).toMatchObject([
      { tokenNonce: tokenOne, releaseCommentId: 3 },
    ]);
  });

  function expectLapsedAtAcquisition(comments: GitHubComment[]) {
    const state = resolve(comments);
    expect(state.live).toEqual([]);
    expect(state.released).toEqual([]);
    expect(state.lapsed).toEqual([
      expect.objectContaining({
        tokenNonce: tokenOne,
        commentId: 1,
        renewalCommentId: 2,
        expiresAt: "2026-08-19T10:15:00.000Z",
        heartbeatOutsideWindow: true,
      }),
    ]);
    const takeover = resolve([
      ...comments,
      {
        id: 4,
        author: "builder",
        createdAt: "2026-08-19T10:20:00.000Z",
        body: encodeArtifact(
          "claim",
          claim(
            "builder",
            laneTwo,
            tokenTwo,
            "2026-08-19T10:20:00.000Z",
            "2026-08-19T10:35:00.000Z",
          ),
        ),
      },
    ]);
    expect(takeover.live).toMatchObject([
      { tokenNonce: tokenTwo, commentId: 4 },
    ]);
    expect(takeover.lapsed).toMatchObject([{ tokenNonce: tokenOne }]);
  }

  it("resolves duplicate heartbeats to the lowest comment ID", () => {
    const comments = compactComments();
    const duplicate = {
      ...comments[1]!,
      id: 3,
      body: encodeArtifact("claim", {
        ...heartbeat(),
        expiresAt: "2026-08-19T10:28:00.000Z",
        renewalCount: 3,
      }),
    };
    for (const ordered of [
      [...comments, duplicate],
      [duplicate, comments[1]!, comments[0]!],
    ]) {
      expect(resolve(ordered).live).toEqual([
        expect.objectContaining({
          tokenNonce: tokenOne,
          renewalCommentId: 2,
          renewalCount: 2,
          expiresAt: "2026-08-19T10:29:00.000Z",
        }),
      ]);
      expect(resolve(ordered).live[0]).not.toHaveProperty(
        "heartbeatOutsideWindow",
      );
    }
  });

  it("fails closed on an unanchored compact heartbeat", () => {
    expect(() => resolve([compactComments()[1]!])).toThrow(
      /original acquisition/,
    );
  });

  it.each([
    ["missing update time", undefined],
    ["future update", "2099-08-19T10:14:00.000Z"],
  ])("rejects a heartbeat with %s", (_name, updatedAt) => {
    const comments = compactComments();
    if (updatedAt === undefined) delete comments[1]!.updatedAt;
    else comments[1]!.updatedAt = updatedAt;
    expect(() => resolve(comments)).toThrow(/heartbeat/);
  });

  it.each([
    ["update time beyond clock skew", "2026-08-19T10:13:00.000Z"],
    ["late update after lapse", "2026-08-19T10:16:00.000Z"],
  ])(
    "lets a heartbeat with %s lapse at its acquisition expiry",
    (_name, updatedAt) => {
      const comments = compactComments();
      comments[1]!.updatedAt = updatedAt;
      expectLapsedAtAcquisition(comments);
    },
  );

  it("lets a first heartbeat posted beyond clock skew lapse at its acquisition expiry", () => {
    const comments = compactComments();
    comments[1]!.createdAt = "2026-08-19T10:02:00.000Z";
    comments[1]!.updatedAt = "2026-08-19T10:02:00.000Z";
    comments[1]!.body = encodeArtifact("claim", {
      ...heartbeat(),
      createdAt: "2026-08-19T10:01:00.000Z",
      renewedAt: "2026-08-19T10:01:00.000Z",
      previousExpiresAt: "2026-08-19T10:15:00.000Z",
      expiresAt: "2026-08-19T10:16:00.000Z",
      renewalCount: 1,
    });
    expect(resolve(comments, "2026-08-19T10:05:00.000Z").live).toEqual([
      expect.objectContaining({
        expiresAt: "2026-08-19T10:15:00.000Z",
        heartbeatOutsideWindow: true,
      }),
    ]);
    expectLapsedAtAcquisition(comments);
  });

  it("lets a heartbeat renewed only after the preceding window closed lapse", () => {
    const comments = compactComments();
    comments[1]!.updatedAt = "2026-08-19T10:16:00.000Z";
    comments[1]!.body = encodeArtifact("claim", {
      ...heartbeat(),
      renewedAt: "2026-08-19T10:16:00.000Z",
      expiresAt: "2026-08-19T10:31:00.000Z",
    });
    expectLapsedAtAcquisition(comments);
  });

  it.each([
    { previousExpiresAt: "2026-08-19T10:14:00.000Z" },
    { renewedAt: "2026-08-19T10:02:00.000Z" },
  ])("anchors the first heartbeat to its acquisition: %j", (invalid) => {
    const comments = compactComments();
    const first = {
      ...heartbeat(),
      renewalCount: 1,
      renewedAt: "2026-08-19T10:01:00.000Z",
      previousExpiresAt: "2026-08-19T10:15:00.000Z",
      expiresAt: "2026-08-19T10:16:00.000Z",
    };
    comments[1]!.updatedAt = first.renewedAt;
    comments[1]!.body = encodeArtifact("claim", first);
    expect(resolve(comments).lapsed).toHaveLength(1);
    comments[1]!.body = encodeArtifact("claim", { ...first, ...invalid });
    comments[1]!.updatedAt = invalid.renewedAt ?? first.renewedAt;
    expect(() => resolve(comments)).toThrow(/acquisition window/);
  });

  it("does not let a heartbeat first created after the acquisition lapsed revive it", () => {
    const comments = compactComments();
    comments[1]!.createdAt = "2026-08-19T10:16:00.000Z";
    comments[1]!.updatedAt = "2026-08-19T10:17:00.000Z";
    comments[1]!.body = encodeArtifact("claim", {
      ...heartbeat(),
      createdAt: comments[1]!.createdAt,
      renewedAt: comments[1]!.updatedAt,
      previousExpiresAt: "2026-08-19T10:18:00.000Z",
      expiresAt: "2026-08-19T10:32:00.000Z",
    });
    expectLapsedAtAcquisition(comments);
  });

  it("validates the compact record version and counters strictly", () => {
    const record = {
      ...claim(
        "builder",
        laneOne,
        tokenOne,
        "2026-08-19T10:01:00.000Z",
        "2026-08-19T10:16:00.000Z",
      ),
      version: 3,
      action: "renew",
      acquisitionCommentId: 1,
      renewedAt: "2026-08-19T10:01:00.000Z",
      previousExpiresAt: "2026-08-19T10:15:00.000Z",
      renewalCount: 1,
    };
    expect(ClaimRenewalRecordSchema.safeParse(record).success).toBe(true);
    for (const invalid of [
      { renewalCount: 0 },
      { acquisitionCommentId: 0 },
      { action: "acquire" },
      { version: 4 },
    ]) {
      expect(
        ClaimRenewalRecordSchema.safeParse({ ...record, ...invalid }).success,
      ).toBe(false);
    }
  });
});

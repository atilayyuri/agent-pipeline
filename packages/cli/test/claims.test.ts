import { describe, expect, it } from "vitest";
import { encodeArtifact } from "../src/artifacts.js";
import { resolveClaimState, resolveLiveClaims } from "../src/claims.js";
import { configDigest } from "../src/config.js";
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
});

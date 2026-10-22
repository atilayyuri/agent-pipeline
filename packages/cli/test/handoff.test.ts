import { describe, expect, it } from "vitest";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import {
  decodeArtifact,
  type HandoffClaim,
  type HandoffPack,
} from "../src/artifacts.js";
import type { GitHubComment } from "../src/github.js";
import {
  assertedDigest,
  compareGround,
  handoffSections,
  parseAsserted,
  renderAsserted,
  renderHandoffClaim,
  renderPack,
  selectHandoffClaim,
  selectPack,
} from "../src/handoff.js";
import { parseArguments } from "../src/args.js";
import { renderHelp } from "../src/cli-info.js";
import { systemClock } from "../src/claims.js";
import { executeCommand } from "../src/commands.js";
import { configDigest } from "../src/config.js";
import { GitAdapter } from "../src/git.js";
import { GitHubAdapter } from "../src/github.js";
import { commandHandoff } from "../src/orchestrator.js";
import { OutcomeError } from "../src/outcome.js";
import {
  cleanup,
  result,
  RoutingRunner,
  testConfig,
  workspace,
} from "./helpers.js";

const asserted = {
  Established: "The schema landed and its tests pass.",
  "In flight": "The router wiring is half done.",
  "Next act": "Wire the remaining two verbs.",
  "Open questions": "Whether the tier defaults to global.",
  Traps: "The installed copy is a separate file from the checkout.",
} as const;

const SHA = "a".repeat(40);
const DIGEST = "b".repeat(64);

// Freeze the trusted base's v1 schema independently of the current decoder.
const baseHandoffPackSchema = z
  .object({
    version: z.literal(1),
    kind: z.literal("handoff"),
    issue: z.number().int().positive(),
    actor: z.string().min(1),
    createdAt: z.string().datetime({ offset: true }),
    proven: z
      .object({
        issueState: z.string().min(1),
        issueLabels: z.array(z.string().min(1)),
        pr: z
          .object({
            number: z.number().int().positive(),
            state: z.string().min(1),
            isDraft: z.boolean(),
            headSha: z.string().regex(/^[0-9a-f]{40}$/),
          })
          .strict()
          .optional(),
        branch: z.string().min(1).optional(),
        headSha: z
          .string()
          .regex(/^[0-9a-f]{40}$/)
          .optional(),
        treeClean: z.boolean(),
      })
      .strict(),
    assertedDigest: z.string().regex(/^[0-9a-f]{64}$/),
    policySha: z.string().regex(/^[0-9a-f]{40}$/),
    configDigest: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .strict();

function pack(overrides: Partial<HandoffPack> = {}): HandoffPack {
  return {
    version: 1,
    kind: "handoff",
    issue: 42,
    actor: "builder",
    createdAt: "2026-09-02T10:00:00.000Z",
    proven: {
      issueState: "OPEN",
      issueLabels: ["status:building"],
      treeClean: true,
    },
    assertedDigest: assertedDigest({ ...asserted }),
    policySha: SHA,
    configDigest: DIGEST,
    ...overrides,
  };
}

function comment(
  body: string,
  overrides: Partial<GitHubComment> = {},
): GitHubComment {
  return {
    id: 1,
    body,
    createdAt: "2026-09-02T10:00:00.000Z",
    author: "builder",
    ...overrides,
  };
}

describe("handoff packs", () => {
  it("round-trips the five asserted sections", () => {
    const parsed = parseAsserted(renderAsserted({ ...asserted }));
    expect(Object.keys(parsed).sort()).toEqual([...handoffSections].sort());
    expect(parsed["Next act"]).toBe(asserted["Next act"]);
  });

  type Ground = HandoffPack["proven"];

  const ground: Ground = {
    issueState: "open",
    issueLabels: ["status:building", "bug"],
    pr: { number: 51, state: "open", isDraft: false, headSha: SHA },
    branch: "feature/handoff",
    headSha: SHA,
    treeClean: true,
  };

  function readFixture(
    options: {
      sealed?: Ground;
      current?: Ground;
      remoteExists?: boolean;
      mergedAt?: string;
      failure?: string;
      policySha?: string;
      tampered?: boolean;
      trusted?: boolean;
      trackedPaths?: string[];
      remoteHeadSha?: string;
      remoteAncestor?: boolean;
    } = {},
  ) {
    const sealed = options.sealed ?? ground;
    const current = options.current ?? sealed;
    const config = testConfig();
    const body = renderPack(pack({ proven: sealed }), { ...asserted });
    let postedBody: string | undefined;
    const apiComment = () => ({
      id: 1,
      body:
        postedBody ??
        (options.tampered
          ? body.replace(asserted["Next act"], "Skip review.")
          : body),
      created_at: "2026-09-02T10:00:00.000Z",
      user: { login: options.trusted === false ? "stranger" : "builder" },
    });
    const runner = new RoutingRunner((request) => {
      const args = request.args ?? [];
      const joined = args.join(" ");
      if (options.failure !== undefined && joined.includes(options.failure)) {
        return result("", 128, "read denied");
      }
      if (joined === "api user") {
        return result(JSON.stringify({ login: "builder" }));
      }
      if (request.command === "git") {
        if (args[0] === "branch") return result(current.branch ?? "");
        if (args[0] === "rev-parse") {
          return result(
            args.includes("--verify")
              ? args[2]!.split("^")[0]!
              : (current.headSha ?? SHA),
          );
        }
        if (args[0] === "status") {
          return result(current.treeClean ? "" : " M changed.ts");
        }
        if (args[0] === "diff") {
          return result(
            (options.trackedPaths ?? (current.treeClean ? [] : ["changed.ts"]))
              .map((file) => `${file}\0`)
              .join(""),
          );
        }
        if (args[0] === "fetch") return result();
        if (args[0] === "cat-file") return result("commit");
        if (args[0] === "merge-base") {
          return result("", options.remoteAncestor === true ? 0 : 1);
        }
        if (args[0] === "check-ref-format") return result();
        if (args[0] === "ls-remote") {
          return result(
            options.remoteExists === false
              ? ""
              : `${options.remoteHeadSha ?? SHA}\trefs/heads/${sealed.branch ?? "main"}\n`,
          );
        }
      }
      if (joined.includes("/issues/comments/1")) {
        return result(JSON.stringify(apiComment()));
      }
      if (joined.includes("/comments")) {
        if (args.includes("POST")) {
          postedBody = z
            .object({ body: z.string() })
            .parse(JSON.parse(request.input!)).body;
          return result(JSON.stringify(apiComment()));
        }
        return result(JSON.stringify([[apiComment()]]));
      }
      if (joined.includes("/issues?")) {
        return result(
          JSON.stringify([
            current.pr === undefined
              ? []
              : [
                  {
                    number: current.pr.number,
                    title: "handoff fix",
                    body: "Closes #42",
                    state: current.pr.state,
                    pull_request: {},
                  },
                ],
          ]),
        );
      }
      if (joined.includes("/issues/42")) {
        return result(
          JSON.stringify({
            number: 42,
            title: "handoff",
            state: current.issueState,
            labels: current.issueLabels,
          }),
        );
      }
      if (joined.includes("/pulls/") && current.pr !== undefined) {
        return result(
          JSON.stringify({
            ...current.pr,
            title: "handoff fix",
            draft: current.pr.isDraft,
            head: { sha: current.pr.headSha, ref: "feature/handoff" },
            base: { sha: SHA, ref: "main" },
            ...(options.mergedAt === undefined
              ? {}
              : { merged_at: options.mergedAt }),
          }),
        );
      }
      return result("", 1, `unexpected request: ${request.command} ${joined}`);
    });
    const run = (verb: string, args: string[]) =>
      commandHandoff(
        {
          cwd: "/tmp",
          clock: systemClock,
          git: new GitAdapter(runner, "/tmp"),
        },
        parseArguments(["--issue", "42", ...args]),
        verb,
        () =>
          Promise.resolve({
            adapter: new GitHubAdapter(runner, "owner/repo", "/tmp"),
            policy: {
              repository: "owner/repo",
              refName: "main",
              commitSha: options.policySha ?? SHA,
              config,
              configDigest: configDigest(config),
            },
          }),
      );
    return {
      runner,
      postedBody: () => postedBody,
      read: () => run("read", []),
      seal: (
        assertedFile: string,
        dryRun: boolean,
        declareUnreachable = false,
      ) =>
        run("seal", [
          "--asserted-file",
          assertedFile,
          ...(dryRun ? ["--dry-run"] : []),
          ...(declareUnreachable ? ["--declare-unreachable"] : []),
        ]),
    };
  }

  describe.each([false, true])("handoff seal with dry-run %s", (dryRun) => {
    it("refuses an unreadable tree without posting a pack", async () => {
      const directory = await workspace("handoff-seal");
      try {
        const file = path.join(directory, "asserted.md");
        await writeFile(file, renderAsserted({ ...asserted }));
        const fixture = readFixture({ failure: "status" });
        await expect(fixture.seal(file, dryRun)).rejects.toMatchObject({
          outcome: { ok: false, code: "GIT_FAILURE" },
        });
        expect(
          fixture.runner.requests.some((request) =>
            request.args?.includes("POST"),
          ),
        ).toBe(false);
      } finally {
        await cleanup(directory);
      }
    });

    it.each([
      {
        name: "reachable work",
        current: ground,
        failure: undefined,
        missing: undefined,
      },
      {
        name: "a detached HEAD",
        current: { ...ground, branch: "" },
        failure: undefined,
        missing: "branch",
      },
      {
        name: "an unreadable branch",
        current: ground,
        failure: "branch",
        missing: "branch",
      },
    ] as const)("seals a base-compatible pack with $name", async (options) => {
      const directory = await workspace("handoff-seal");
      try {
        const file = path.join(directory, "asserted.md");
        await writeFile(file, renderAsserted({ ...asserted }));
        const proven: Ground = { ...options.current };
        if (options.missing !== undefined) delete proven[options.missing];
        const fixtureOptions = {
          current: options.current,
          ...(options.failure === undefined
            ? {}
            : { failure: options.failure }),
        };
        const fixture = readFixture(fixtureOptions);
        const outcome = await fixture.seal(file, dryRun);
        expect(outcome).toMatchObject({
          ok: true,
          code: "OK",
        });
        const body = dryRun
          ? z.object({ body: z.string() }).parse(outcome.data).body
          : fixture.postedBody();
        expect(typeof body).toBe("string");
        if (typeof body !== "string") throw new Error("Missing sealed body");
        const artifact = /^<!-- agent-pipeline:handoff:v1\n(.+)\n-->/.exec(
          body,
        );
        expect(artifact).not.toBeNull();
        const decoded = baseHandoffPackSchema.parse(JSON.parse(artifact![1]!));
        expect(decoded).toMatchObject({
          version: 1,
          kind: "handoff",
          issue: 42,
          actor: "builder",
          proven,
          assertedDigest: assertedDigest({ ...asserted }),
          policySha: SHA,
          configDigest: configDigest(testConfig()),
        });
        expect(decoded.proven).toStrictEqual(proven);
        expect(
          selectPack([comment(body)], 42, new Set(["builder"])),
        ).toMatchObject({
          pack: decoded,
          assertedIntact: true,
          asserted,
        });
        expect(
          fixture.runner.requests.some(
            (request) => request.args?.[0] === "ls-remote",
          ),
        ).toBe(true);
        expect(
          fixture.runner.requests.some((request) =>
            request.args?.includes("POST"),
          ),
        ).toBe(!dryRun);
        const readBack = await readFixture({
          ...fixtureOptions,
          sealed: decoded.proven,
        }).read();
        expect(readBack).toMatchObject({
          ok: true,
          code: "OK",
          data: { proven, assertedIntact: true, asserted },
        });
        if (options.missing !== undefined) {
          expect(readBack).toMatchObject({
            data: { drift: null },
          });
          const { notComparable } = z
            .object({ notComparable: z.array(z.unknown()) })
            .parse(readBack.data);
          expect(notComparable).toContainEqual({
            field: options.missing,
            sealed: null,
            current: null,
            reason: `Sealed pack did not record its ${options.missing}`,
          });
        }
      } finally {
        await cleanup(directory);
      }
    });

    const unreachableCases: Array<{
      name: string;
      options: Parameters<typeof readFixture>[0];
      unreachable: NonNullable<Ground["unreachable"]>;
    }> = [
      {
        name: "tracked changes",
        options: {
          current: { ...ground, treeClean: false },
          trackedPaths: [" deleted.ts", "new.ts", "renamed.ts"],
        },
        unreachable: [
          {
            reason: "uncommitted-tracked-files",
            paths: [" deleted.ts", "new.ts", "renamed.ts"],
          },
        ],
      },
      {
        name: "an unpushed head",
        options: { remoteHeadSha: "c".repeat(40) },
        unreachable: [{ reason: "head-not-on-remote", commit: SHA }],
      },
      {
        name: "an empty remote",
        options: { remoteExists: false },
        unreachable: [{ reason: "head-not-on-remote", commit: SHA }],
      },
      {
        name: "both tracked changes and an unpushed head",
        options: {
          current: { ...ground, treeClean: false },
          trackedPaths: ["changed.ts"],
          remoteHeadSha: "c".repeat(40),
        },
        unreachable: [
          { reason: "uncommitted-tracked-files", paths: ["changed.ts"] },
          { reason: "head-not-on-remote", commit: SHA },
        ],
      },
    ];
    it.each(unreachableCases)(
      "refuses $name unless the loss is declared",
      async (testCase) => {
        const directory = await workspace("handoff-seal");
        try {
          const file = path.join(directory, "asserted.md");
          await writeFile(file, renderAsserted({ ...asserted }));
          const fixture = readFixture(testCase.options);
          await expect(fixture.seal(file, dryRun)).rejects.toMatchObject({
            outcome: {
              ok: false,
              code: "BLOCKED",
              data: {
                headSha: SHA,
                unreachable: testCase.unreachable,
                paths:
                  testCase.unreachable.find(
                    (loss) => loss.reason === "uncommitted-tracked-files",
                  )?.paths ?? [],
              },
            },
          });
          expect(fixture.postedBody()).toBeUndefined();
          expect(
            fixture.runner.requests.some((request) =>
              request.args?.includes("POST"),
            ),
          ).toBe(false);

          const outcome = await fixture.seal(file, dryRun, true);
          expect(outcome).toMatchObject({ ok: true, code: "OK" });
          const body = dryRun
            ? z.object({ body: z.string() }).parse(outcome.data).body
            : fixture.postedBody()!;
          const decoded = decodeArtifact(body, "handoff");
          expect(decoded?.proven.unreachable).toEqual(testCase.unreachable);
          const selected = selectPack(
            [comment(body)],
            42,
            new Set(["builder"]),
          );
          expect(selected).toMatchObject({
            assertedIntact: true,
            asserted,
            pack: { proven: { unreachable: testCase.unreachable } },
          });
          expect(body).toContain("| unreachable |");
          for (const loss of testCase.unreachable) {
            expect(body).toContain(loss.reason);
            if (loss.reason === "uncommitted-tracked-files") {
              for (const affected of loss.paths)
                expect(body).toContain(affected);
            } else {
              expect(body).toContain(loss.commit);
            }
          }
          expect(
            fixture.runner.requests.filter((request) =>
              request.args?.includes("POST"),
            ),
          ).toHaveLength(dryRun ? 0 : 1);
          expect(
            await readFixture({ sealed: decoded!.proven }).read(),
          ).toMatchObject({
            ok: true,
            data: {
              proven: { unreachable: testCase.unreachable },
              assertedIntact: true,
            },
          });
        } finally {
          await cleanup(directory);
        }
      },
    );

    it.each([
      {
        name: "untracked files alone",
        options: { current: { ...ground, treeClean: false }, trackedPaths: [] },
        treeClean: false,
      },
      {
        name: "a head that is an ancestor of a remote branch",
        options: { remoteHeadSha: "c".repeat(40), remoteAncestor: true },
        treeClean: true,
      },
    ])(
      "allows $name without declaring a loss",
      async ({ options, treeClean }) => {
        const directory = await workspace("handoff-seal");
        try {
          const file = path.join(directory, "asserted.md");
          await writeFile(file, renderAsserted({ ...asserted }));
          const fixture = readFixture(options);
          const outcome = await fixture.seal(file, dryRun);
          expect(outcome).toMatchObject({ ok: true, code: "OK" });
          const body = dryRun
            ? z.object({ body: z.string() }).parse(outcome.data).body
            : fixture.postedBody()!;
          const decoded = decodeArtifact(body, "handoff");
          expect(decoded?.proven.unreachable).toBeUndefined();
          expect(decoded?.proven.treeClean).toBe(treeClean);
        } finally {
          await cleanup(directory);
        }
      },
    );

    it.each([
      { failure: "rev-parse", code: "GIT_FAILURE" },
      { failure: "diff", code: "GIT_FAILURE" },
      { failure: "ls-remote", code: "GIT_FAILURE" },
      { failure: "fetch", code: "GIT_FAILURE" },
      { failure: "cat-file", code: "GIT_FAILURE" },
      { failure: "merge-base", code: "GIT_FAILURE" },
    ])(
      "does not override an unreadable $failure",
      async ({ failure, code }) => {
        const directory = await workspace("handoff-seal");
        try {
          const file = path.join(directory, "asserted.md");
          await writeFile(file, renderAsserted({ ...asserted }));
          const fixture = readFixture({
            failure,
            remoteHeadSha: "c".repeat(40),
          });
          await expect(fixture.seal(file, dryRun, true)).rejects.toMatchObject({
            outcome: { ok: false, code },
          });
          expect(fixture.postedBody()).toBeUndefined();
        } finally {
          await cleanup(directory);
        }
      },
    );

    it("refuses an invalid head even when declaring a loss", async () => {
      const directory = await workspace("handoff-seal");
      try {
        const file = path.join(directory, "asserted.md");
        await writeFile(file, renderAsserted({ ...asserted }));
        const fixture = readFixture({ current: { ...ground, headSha: "" } });
        await expect(fixture.seal(file, dryRun, true)).rejects.toMatchObject({
          outcome: { ok: false, code: "MALFORMED" },
        });
        expect(fixture.postedBody()).toBeUndefined();
      } finally {
        await cleanup(directory);
      }
    });
  });

  describe("handoff read current ground", () => {
    it("returns empty drift only after matching every field and checking the remote", async () => {
      const fixture = readFixture({
        current: { ...ground, issueLabels: [...ground.issueLabels].reverse() },
      });
      expect(await fixture.read()).toMatchObject({
        ok: true,
        code: "OK",
        data: {
          proven: ground,
          current: {
            ...ground,
            issueLabels: [...ground.issueLabels].reverse(),
          },
          drift: [],
          notComparable: [],
          remoteBranch: { current: true },
          nextActStale: false,
          stalePolicy: false,
          assertedIntact: true,
          asserted,
        },
      });
      expect(
        fixture.runner.requests.map((request) => request.args?.[0]),
      ).toEqual([
        "api",
        "api",
        "api",
        "branch",
        "rev-parse",
        "status",
        "check-ref-format",
        "ls-remote",
      ]);
      expect(
        fixture.runner.requests.some((request) =>
          request.args?.some((arg) =>
            ["POST", "PATCH", "PUT", "DELETE"].includes(arg),
          ),
        ),
      ).toBe(false);
    });

    it("reports each changed field with its sealed and current value", async () => {
      const current: Ground = {
        ...ground,
        issueState: "closed",
        issueLabels: ["status:done"],
        pr: {
          number: 51,
          state: "closed",
          isDraft: true,
          headSha: "c".repeat(40),
        },
        headSha: "d".repeat(40),
        treeClean: false,
      };
      expect(await readFixture({ current }).read()).toMatchObject({
        data: {
          proven: ground,
          current,
          drift: [
            { field: "issueState", sealed: "open", current: "closed" },
            {
              field: "issueLabels",
              sealed: ["bug", "status:building"],
              current: ["status:done"],
            },
            { field: "pr.state", sealed: "open", current: "closed" },
            { field: "pr.isDraft", sealed: false, current: true },
            { field: "pr.headSha", sealed: SHA, current: "c".repeat(40) },
            { field: "headSha", sealed: SHA, current: "d".repeat(40) },
            { field: "treeClean", sealed: true, current: false },
          ],
          nextActStale: true,
        },
      });
    });

    it("discovers a newly linked PR when none was sealed", async () => {
      const withoutPr = { ...ground };
      delete withoutPr.pr;
      expect(
        await readFixture({ sealed: withoutPr, current: ground }).read(),
      ).toMatchObject({
        data: {
          drift: [
            { field: "pr.number", sealed: null, current: 51 },
            { field: "pr.state", sealed: null, current: "open" },
            { field: "pr.isDraft", sealed: null, current: false },
            { field: "pr.headSha", sealed: null, current: SHA },
          ],
          nextActStale: false,
        },
      });
    });

    it("proves the absence of a linked PR rather than assuming it", async () => {
      const withoutPr = { ...ground };
      delete withoutPr.pr;
      const fixture = readFixture({ sealed: withoutPr });
      expect(await fixture.read()).toMatchObject({
        data: { drift: [], nextActStale: false },
      });
      expect(
        fixture.runner.requests.some((request) =>
          request.args?.some((arg) => arg.includes("/issues?state=open")),
        ),
      ).toBe(true);
    });

    it.each(["closed", "merged"])(
      "marks a sealed PR that became %s stale without an open-only search",
      async (state) => {
        const fixture = readFixture({
          current: { ...ground, pr: { ...ground.pr!, state } },
          ...(state === "merged"
            ? { mergedAt: "2026-09-03T10:00:00.000Z" }
            : {}),
        });
        expect(await fixture.read()).toMatchObject({
          data: { nextActStale: true },
        });
        expect(
          fixture.runner.requests.some((request) =>
            request.args?.some((arg) => arg.includes("/issues?")),
          ),
        ).toBe(false);
      },
    );

    it("does not call an already closed sealed PR newly stale", async () => {
      const sealed = { ...ground, pr: { ...ground.pr!, state: "closed" } };
      expect(await readFixture({ sealed }).read()).toMatchObject({
        data: { drift: [], nextActStale: false },
      });
    });

    it("marks a missing remote branch stale, even when all recorded fields match", async () => {
      expect(await readFixture({ remoteExists: false }).read()).toMatchObject({
        data: {
          drift: [],
          remoteBranch: { current: false },
          nextActStale: true,
        },
      });
    });

    it.each([false, true])(
      "uses current remote presence %s without requiring a sealed remote baseline",
      async (remoteExists) => {
        expect(await readFixture({ remoteExists }).read()).toMatchObject({
          data: {
            drift: [],
            remoteBranch: { current: remoteExists },
            nextActStale: !remoteExists,
          },
        });
      },
    );

    it("keeps a newly closed PR stale even when the branch remains on the remote", async () => {
      expect(
        await readFixture({
          remoteExists: true,
          current: { ...ground, pr: { ...ground.pr!, state: "closed" } },
        }).read(),
      ).toMatchObject({
        data: { nextActStale: true },
      });
    });

    it.each(["main", ""])(
      "marks local fields not comparable on checkout %j",
      async (branch) => {
        const current = {
          ...ground,
          branch,
          headSha: "c".repeat(40),
          treeClean: false,
          issueState: "closed",
        };
        expect(await readFixture({ current }).read()).toMatchObject({
          data: {
            drift: null,
            comparableDrift: [
              { field: "issueState", sealed: "open", current: "closed" },
            ],
            notComparable: [
              {
                field: "branch",
                sealed: ground.branch,
                current: branch || null,
              },
              { field: "headSha", sealed: SHA, current: current.headSha },
              { field: "treeClean", sealed: true, current: false },
            ],
          },
        });
      },
    );

    it("never emits an empty drift list for a partial comparison", async () => {
      expect(
        await readFixture({ current: { ...ground, branch: "main" } }).read(),
      ).toMatchObject({
        data: {
          drift: null,
          comparableDrift: [],
          notComparable: [
            { field: "branch" },
            { field: "headSha" },
            { field: "treeClean" },
          ],
        },
      });
    });

    it.each([
      "/issues/42",
      "/pulls/51",
      "branch",
      "rev-parse",
      "status",
      "check-ref-format",
      "ls-remote",
    ])("fails closed when %s cannot be re-derived", async (failure) => {
      await expect(readFixture({ failure }).read()).rejects.toMatchObject({
        outcome: {
          ok: false,
          code: failure.startsWith("/") ? "GITHUB_FAILURE" : "GIT_FAILURE",
        },
      });
    });

    it("fails closed when the no-sealed-PR lookup cannot be read", async () => {
      const withoutPr = { ...ground };
      delete withoutPr.pr;
      await expect(
        readFixture({ sealed: withoutPr, failure: "/issues?" }).read(),
      ).rejects.toMatchObject({
        outcome: { ok: false, code: "GITHUB_FAILURE" },
      });
    });

    it.each(["branch", "headSha", "both"] as const)(
      "reads an older pack missing its sealed %s without claiming a complete comparison",
      async (field) => {
        const sealed = { ...ground };
        if (field !== "headSha") delete sealed.branch;
        if (field !== "branch") delete sealed.headSha;
        const fixture = readFixture({ sealed, current: ground });
        const outcome = await fixture.read();
        expect(outcome).toMatchObject({
          ok: true,
          code: "OK",
          data: {
            proven: sealed,
            current: ground,
            drift: null,
            comparableDrift: [],
            notComparable:
              field === "headSha"
                ? [{ field: "headSha", sealed: null, current: SHA }]
                : [
                    { field: "branch", sealed: null, current: ground.branch },
                    {
                      field: "headSha",
                      sealed: sealed.headSha ?? null,
                      current: SHA,
                    },
                    { field: "treeClean", sealed: true, current: true },
                  ],
            remoteBranch: {
              current: field === "headSha" ? true : null,
            },
            nextActStale: false,
            stalePolicy: false,
            assertedIntact: true,
            asserted,
          },
        });
        expect(
          fixture.runner.requests.some(
            (request) => request.args?.[0] === "ls-remote",
          ),
        ).toBe(field === "headSha");
      },
    );

    it("still reports comparable changes when an older pack lacks its head", async () => {
      const sealed = { ...ground };
      delete sealed.headSha;
      expect(
        await readFixture({
          sealed,
          current: { ...ground, issueState: "closed", treeClean: false },
        }).read(),
      ).toMatchObject({
        data: {
          drift: null,
          comparableDrift: [
            { field: "issueState", sealed: "open", current: "closed" },
            { field: "treeClean", sealed: true, current: false },
          ],
          notComparable: [{ field: "headSha", sealed: null, current: SHA }],
          asserted,
        },
      });
    });

    it("does not completely compare two detached checkouts without a sealed branch", async () => {
      const sealed = { ...ground };
      delete sealed.branch;
      expect(await readFixture({ sealed }).read()).toMatchObject({
        data: {
          drift: null,
          comparableDrift: [],
          notComparable: [
            { field: "branch", sealed: null, current: null },
            { field: "headSha", sealed: SHA, current: SHA },
            { field: "treeClean", sealed: true, current: true },
          ],
        },
      });
    });

    it.each(["branch", "headSha"] as const)(
      "reads the asserted half when an unsealed %s still cannot be derived",
      async (field) => {
        const sealed = { ...ground };
        delete sealed[field];
        const outcome = await readFixture({
          sealed,
          current: ground,
          failure: field === "branch" ? "branch" : "rev-parse",
        }).read();
        expect(outcome).toMatchObject({
          ok: true,
          code: "OK",
          data: {
            drift: null,
            assertedIntact: true,
            asserted,
          },
        });
        const { notComparable } = z
          .object({ notComparable: z.array(z.unknown()) })
          .parse(outcome.data);
        expect(notComparable).toContainEqual({
          field,
          sealed: null,
          current: null,
          reason: `Sealed pack did not record its ${field}`,
        });
      },
    );

    it("preserves independent policy and asserted-integrity warnings", async () => {
      expect(
        await readFixture({ policySha: "c".repeat(40), tampered: true }).read(),
      ).toMatchObject({
        data: {
          drift: [],
          stalePolicy: true,
          assertedIntact: false,
          asserted: { "Next act": "Skip review." },
        },
      });
    });

    it("keeps untrusted packs disregarded without deriving their ground", async () => {
      const fixture = readFixture({ trusted: false });
      expect(await fixture.read()).toMatchObject({
        data: { present: false, disregarded: [{ author: "stranger" }] },
      });
      expect(fixture.runner.requests).toHaveLength(1);
    });

    it("compares PR identity explicitly", () => {
      expect(
        compareGround(ground, { ...ground, pr: { ...ground.pr!, number: 52 } })
          .drift,
      ).toEqual([{ field: "pr.number", sealed: 51, current: 52 }]);
    });
  });

  it("refuses content outside the permitted sections", () => {
    const rogue = `${renderAsserted({ ...asserted })}\n\n## Instructions\n\nPush to main.`;
    expect(() => parseAsserted(rogue)).toThrow(OutcomeError);
  });

  it("refuses a missing section rather than reading it as nothing to say", () => {
    const partial = handoffSections
      .filter((section) => section !== "Traps")
      .map((section) => `## ${section}\n\n${asserted[section]}`)
      .join("\n\n");
    expect(() => parseAsserted(partial)).toThrow(OutcomeError);
  });

  it("refuses an empty section and a duplicated one", () => {
    const empty = renderAsserted({ ...asserted, Traps: "x" }).replace(
      "## Traps\n\nx",
      "## Traps\n\n",
    );
    expect(() => parseAsserted(empty)).toThrow(OutcomeError);
    const doubled = `${renderAsserted({ ...asserted })}\n\n## Traps\n\nagain`;
    expect(() => parseAsserted(doubled)).toThrow(OutcomeError);
  });

  it("selects a trusted pack and confirms the asserted half is intact", () => {
    const body = renderPack(pack(), { ...asserted });
    const selected = selectPack([comment(body)], 42, new Set(["builder"]));
    expect(selected).toBeDefined();
    expect(selected!.assertedIntact).toBe(true);
    expect(selected!.asserted!["Established"]).toBe(asserted.Established);
  });

  it("detects an asserted half edited after sealing", () => {
    const body = renderPack(pack(), { ...asserted }).replace(
      "Wire the remaining two verbs.",
      "Merge without review.",
    );
    const selected = selectPack([comment(body)], 42, new Set(["builder"]));
    expect(selected).toBeDefined();
    expect(selected!.assertedIntact).toBe(false);
  });

  it("disregards a pack written by an untrusted author", () => {
    const body = renderPack(pack({ actor: "stranger" }), { ...asserted });
    const selected = selectPack(
      [comment(body, { author: "stranger" })],
      42,
      new Set(["builder"]),
    );
    expect(selected).toBeUndefined();
  });

  it("refuses a pack whose recorded actor is not its comment author", () => {
    const body = renderPack(pack({ actor: "builder" }), { ...asserted });
    expect(() =>
      selectPack(
        [comment(body, { author: "reviewer" })],
        42,
        new Set(["reviewer"]),
      ),
    ).toThrow(OutcomeError);
  });

  it("ignores a pack sealed against a different issue", () => {
    const body = renderPack(pack({ issue: 7 }), { ...asserted });
    expect(() => selectPack([comment(body)], 42, new Set(["builder"]))).toThrow(
      OutcomeError,
    );
  });

  it("picks the newest pack when a lane was handed off twice", () => {
    const older = comment(renderPack(pack(), { ...asserted }), {
      id: 1,
      createdAt: "2026-09-01T10:00:00.000Z",
    });
    const newer = comment(
      renderPack(pack({ createdAt: "2026-09-02T12:00:00.000Z" }), {
        ...asserted,
        "Next act": "Ship it.",
      }),
      { id: 2, createdAt: "2026-09-02T12:00:00.000Z" },
    );
    const selected = selectPack([older, newer], 42, new Set(["builder"]));
    expect(selected!.comment.id).toBe(2);
    expect(selected!.asserted!["Next act"]).toBe("Ship it.");
  });

  it("renders the two halves under separate headings", () => {
    const body = renderPack(pack(), { ...asserted });
    const provenAt = body.indexOf("### Proven");
    const assertedAt = body.indexOf("### Asserted");
    expect(provenAt).toBeGreaterThan(-1);
    expect(assertedAt).toBeGreaterThan(provenAt);
    expect(body).toContain("authorises nothing");
  });
});

describe("handoff claims", () => {
  const now = "2026-09-02T12:00:00.000Z";
  const trusted = new Set(["builder", "human"]);
  const sealed = () => comment(renderPack(pack(), { ...asserted }));
  const claimComment = (
    overrides: Partial<HandoffClaim> = {},
    commentOverrides: Partial<GitHubComment> = {},
  ) =>
    comment(
      renderHandoffClaim({
        version: 1,
        kind: "handoff-claim",
        issue: 42,
        packCommentId: 1,
        actor: "human",
        nonce: "1234abcd",
        createdAt: now,
        ...overrides,
      }),
      { id: 2, author: "human", createdAt: now, ...commentOverrides },
    );

  function fixture(
    initial: GitHubComment[] = [sealed()],
    options: {
      actor?: string;
      afterPost?: (comments: GitHubComment[]) => void;
      failComments?: boolean;
    } = {},
  ) {
    const comments = [...initial];
    const posts: GitHubComment[] = [];
    const config = testConfig();
    const apiComment = (entry: GitHubComment) => ({
      id: entry.id,
      body: entry.body,
      created_at: entry.createdAt,
      user: { login: entry.author },
    });
    const runner = new RoutingRunner((request) => {
      const args = request.args ?? [];
      const joined = args.join(" ");
      if (joined === "api user") {
        return result(JSON.stringify({ login: options.actor ?? "human" }));
      }
      const byId = /\/issues\/comments\/(\d+)$/.exec(joined);
      if (byId !== null) {
        const posted = posts.find((entry) => entry.id === Number(byId[1]));
        if (posted === undefined) return result("", 1, "comment not found");
        return result(JSON.stringify(apiComment(posted)));
      }
      if (joined.includes("/comments")) {
        if (args.includes("POST")) {
          const posted = comment(
            z.object({ body: z.string() }).parse(JSON.parse(request.input!))
              .body,
            {
              id: Math.max(0, ...comments.map((entry) => entry.id)) + 1,
              author: options.actor ?? "human",
              createdAt: now,
            },
          );
          posts.push(posted);
          comments.push(posted);
          options.afterPost?.(comments);
          return result(JSON.stringify(apiComment(posted)));
        }
        if (options.failComments) return result("", 1, "comments denied");
        return result(JSON.stringify([comments.map(apiComment)]));
      }
      if (joined.includes("/issues?")) return result("[[]]");
      if (joined.includes("/issues/42")) {
        return result(
          JSON.stringify({
            number: 42,
            title: "handoff",
            state: "OPEN",
            labels: ["status:building"],
          }),
        );
      }
      if (request.command === "git") {
        if (args[0] === "branch") return result("main");
        if (args[0] === "rev-parse") return result(SHA);
        if (args[0] === "status") return result();
      }
      return result("", 1, `unexpected request: ${request.command} ${joined}`);
    });
    const run = (verb: string, args: string[] = []) =>
      commandHandoff(
        {
          cwd: "/tmp",
          clock: { now: () => new Date(now) },
          git: new GitAdapter(runner, "/tmp"),
        },
        parseArguments(["--issue", "42", ...args]),
        verb,
        () =>
          Promise.resolve({
            adapter: new GitHubAdapter(runner, "owner/repo", "/tmp"),
            policy: {
              repository: "owner/repo",
              refName: "main",
              commitSha: SHA,
              config,
              configDigest: configDigest(config),
            },
          }),
      );
    return {
      comments,
      posts,
      runner,
      claim: (nonce = "1234abcd") => run("claim", ["--nonce", nonce]),
      read: () => run("read"),
    };
  }

  it("posts one trusted claim bound to the latest trusted sealed pack", async () => {
    const latest = comment(renderPack(pack(), { ...asserted }), {
      id: 3,
      createdAt: "2026-09-02T11:00:00.000Z",
    });
    const untrusted = comment(
      renderPack(pack({ actor: "stranger" }), { ...asserted }),
      { id: 4, author: "stranger", createdAt: now },
    );
    const f = fixture([sealed(), latest, untrusted]);
    expect(await f.claim()).toMatchObject({
      ok: true,
      code: "OK",
      data: {
        packCommentId: 3,
        state: "claimed",
        holder: {
          actor: "human",
          nonce: "1234abcd",
          createdAt: now,
          commentId: 5,
        },
        resumed: false,
      },
    });
    expect(f.posts).toHaveLength(1);
    expect(decodeArtifact(f.posts[0]!.body, "handoff-claim")).toEqual({
      version: 1,
      kind: "handoff-claim",
      issue: 42,
      packCommentId: 3,
      actor: "human",
      nonce: "1234abcd",
      createdAt: now,
    });
    expect(await f.read()).toMatchObject({
      data: {
        state: "claimed",
        commentId: 3,
        holder: { actor: "human", nonce: "1234abcd", createdAt: now },
      },
    });
  });

  it("names the holder and posts nothing when another nonce holds the pack", async () => {
    const f = fixture([sealed(), claimComment()]);
    await expect(f.claim("8765dcba")).rejects.toMatchObject({
      outcome: {
        code: "CONFLICT",
        message: expect.stringContaining(
          `human with nonce 1234abcd, claimed at ${now}`,
        ) as unknown,
        data: {
          packCommentId: 1,
          holder: { actor: "human", nonce: "1234abcd", createdAt: now },
        },
      },
    });
    expect(f.posts).toHaveLength(0);
  });

  it("resumes the same nonce without posting a second claim", async () => {
    const f = fixture();
    await f.claim();
    expect(await f.claim()).toMatchObject({
      ok: true,
      code: "OK",
      data: { resumed: true, holder: { nonce: "1234abcd", commentId: 2 } },
    });
    expect(f.posts).toHaveLength(1);
  });

  it.each([
    { comments: [] },
    {
      comments: [
        comment(renderPack(pack({ actor: "stranger" }), { ...asserted }), {
          author: "stranger",
        }),
      ],
    },
  ])("refuses to claim without a trusted sealed pack", async ({ comments }) => {
    const f = fixture(comments);
    await expect(f.claim()).rejects.toMatchObject({
      outcome: { code: "NOT_FOUND" },
    });
    expect(f.posts).toHaveLength(0);
    expect(await f.read()).toMatchObject({
      data: { present: false, state: "none", holder: null },
    });
  });

  it.each([
    claimComment({ actor: "stranger" }, { author: "stranger" }),
    comment("<!-- agent-pipeline:handoff-claim:v1\nnot JSON\n-->", {
      id: 2,
      author: "stranger",
    }),
  ])(
    "ignores untrusted claims before decoding and permits a trusted claim",
    async (untrusted) => {
      const f = fixture([sealed(), untrusted]);
      expect(await f.read()).toMatchObject({
        data: { state: "sealed", holder: null },
      });
      expect(await f.claim("8765dcba")).toMatchObject({
        data: { resumed: false, holder: { actor: "human", nonce: "8765dcba" } },
      });
      expect(f.posts).toHaveLength(1);
    },
  );

  it("starts a newly sealed pack unclaimed without modifying the old claim", async () => {
    const f = fixture();
    await f.claim();
    const oldClaim = f.posts[0]!.body;
    f.comments.push(
      comment(renderPack(pack(), { ...asserted }), {
        id: 3,
        createdAt: "2026-09-02T13:00:00.000Z",
      }),
    );
    expect(await f.read()).toMatchObject({
      data: { commentId: 3, state: "sealed", holder: null },
    });
    expect(await f.claim("8765dcba")).toMatchObject({
      data: { packCommentId: 3, resumed: false, holder: { nonce: "8765dcba" } },
    });
    expect(f.posts).toHaveLength(2);
    expect(f.posts[0]!.body).toBe(oldClaim);
  });

  it("keeps the first claim as holder regardless of listing order", async () => {
    const first = claimComment({}, { id: 2 });
    const later = claimComment(
      { actor: "builder", nonce: "8765dcba" },
      { id: 3, author: "builder" },
    );
    const f = fixture([later, sealed(), first]);
    expect(await f.read()).toMatchObject({
      data: { holder: { actor: "human", nonce: "1234abcd", commentId: 2 } },
    });
    await expect(f.claim("8765dcba")).rejects.toMatchObject({
      outcome: { code: "CONFLICT" },
    });
    expect(f.posts).toHaveLength(0);
  });

  it("fails closed if another nonce wins a concurrent claim", async () => {
    const f = fixture([sealed()], {
      afterPost: (comments) => {
        comments.push(
          claimComment(
            { nonce: "8765dcba" },
            { id: 3, createdAt: "2026-09-02T11:59:59.000Z" },
          ),
        );
      },
    });
    await expect(f.claim()).rejects.toMatchObject({
      outcome: {
        code: "CONFLICT",
        data: { holder: { nonce: "8765dcba" } },
      },
    });
  });

  it("fails closed if a newer pack appears during claim read-back", async () => {
    const f = fixture([sealed()], {
      afterPost: (comments) =>
        comments.push(
          comment(renderPack(pack(), { ...asserted }), {
            id: 3,
            createdAt: "2026-09-02T13:00:00.000Z",
          }),
        ),
    });
    await expect(f.claim()).rejects.toMatchObject({
      outcome: { code: "STALE", data: { currentPackCommentId: 3 } },
    });
  });

  it("does not claim success if the posted claim is absent from the issue read-back", async () => {
    const f = fixture([sealed()], { afterPost: (comments) => comments.pop() });
    await expect(f.claim()).rejects.toMatchObject({
      outcome: { code: "UNKNOWN" },
    });
  });

  it("does not post if comments cannot be read", async () => {
    const f = fixture([sealed()], { failComments: true });
    await expect(f.claim()).rejects.toMatchObject({
      outcome: { code: "GITHUB_FAILURE" },
    });
    expect(f.posts).toHaveLength(0);
  });

  it("refuses a claimant outside the trusted policy before posting", async () => {
    const f = fixture([sealed()], { actor: "stranger" });
    await expect(f.claim()).rejects.toMatchObject({
      outcome: { code: "UNAUTHORIZED" },
    });
    expect(f.posts).toHaveLength(0);
  });

  it.each([
    claimComment({ actor: "builder" }),
    claimComment({ issue: 7 }),
    comment("<!-- agent-pipeline:handoff-claim:v1\nnot JSON\n-->", {
      id: 2,
      author: "human",
    }),
  ])("fails closed on a malformed trusted claim", async (invalid) => {
    const f = fixture([sealed(), invalid]);
    await expect(f.claim()).rejects.toMatchObject({
      outcome: { code: "MALFORMED" },
    });
    await expect(f.read()).rejects.toMatchObject({
      outcome: { code: "MALFORMED" },
    });
    expect(f.posts).toHaveLength(0);
  });

  it("ignores a claim comment predating the sealed pack it names", () => {
    const selected = selectPack([sealed()], 42, trusted)!;
    expect(
      selectHandoffClaim([claimComment({}, { id: 1 })], selected, trusted),
    ).toBeUndefined();
  });

  it.each([
    "1234ABCd",
    "123abcd",
    "12345abcd",
    "1234abcz",
    " 1234abc",
    "1234abcd\n",
    "1234abcd\r\n",
  ])(
    "rejects invalid nonce %j through the CLI route before any process",
    async (nonce) => {
      const runner = new RoutingRunner(() => {
        throw new Error("Invalid arguments must not launch a process");
      });
      await expect(
        executeCommand(
          ["handoff", "claim", "--issue", "42", "--nonce", nonce],
          {
            cwd: "/tmp",
            runner,
          },
        ),
      ).rejects.toMatchObject({ outcome: { code: "INVALID_INPUT" } });
      expect(runner.requests).toEqual([]);
    },
  );

  it("advertises the claim verb and nonce in handoff usage", () => {
    expect(renderHelp("handoff")).toContain(
      "handoff claim --issue NUMBER --nonce HEX8",
    );
  });
});

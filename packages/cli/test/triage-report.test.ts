import { describe, expect, it } from "vitest";
import { CLI_VERSION } from "../src/cli-info.js";
import { executeCommand } from "../src/commands.js";
import { configToYaml } from "../src/config.js";
import { result, RoutingRunner, testConfig } from "./helpers.js";

const policySha = "a".repeat(40);

function runnerFor(labels: string[] = [], config = testConfig()) {
  let currentLabels = labels;
  const runner = new RoutingRunner((request) => {
    const args = request.args ?? [];
    const joined = args.join(" ");
    if (request.command === "git" && joined === "remote get-url origin") {
      return result("https://github.com/owner/repo.git\n");
    }
    if (request.command !== "gh") {
      throw new Error(`Unexpected request: ${request.command} ${joined}`);
    }
    if (joined === "api repos/owner/repo") {
      return result(JSON.stringify({ default_branch: "main" }));
    }
    if (joined === "api repos/owner/repo/commits/main") {
      return result(JSON.stringify({ sha: policySha }));
    }
    if (
      joined ===
      `api repos/owner/repo/contents/.agent-pipeline.yml?ref=${policySha}`
    ) {
      return result(
        JSON.stringify({
          type: "file",
          encoding: "base64",
          content: Buffer.from(configToYaml(config)).toString("base64"),
          sha: "b".repeat(40),
        }),
      );
    }
    if (joined === "api repos/owner/repo/issues/9") {
      return result(
        JSON.stringify({
          number: 9,
          title: "Unlabelled issue",
          body: "Issue body",
          state: "open",
          user: { login: "reporter" },
          labels: currentLabels,
        }),
      );
    }
    if (joined === "api user")
      return result(JSON.stringify({ login: "triager" }));
    if (
      joined.includes("/issues/9/comments?") ||
      joined.includes("/pulls?state=all")
    )
      return result("[[]]");
    if (joined.includes("/issues?state=open"))
      return result(
        JSON.stringify([
          [
            {
              number: 9,
              title: "Issue",
              body: "",
              state: "open",
              user: { login: "reporter" },
              labels: currentLabels,
            },
          ],
        ]),
      );
    if (args.includes("PUT") && joined.includes("/issues/9/labels")) {
      currentLabels = (
        JSON.parse(request.input ?? "{}") as { labels: string[] }
      ).labels;
      return result(JSON.stringify(currentLabels));
    }
    throw new Error(`Unexpected request: ${request.command} ${joined}`);
  });
  return { runner, labels: () => currentLabels };
}

describe("unlabelled issue handling", () => {
  it("inspects, routes, and labels an unlabelled issue through triage", async () => {
    const fixture = runnerFor();

    const inspected = await executeCommand(
      ["triage", "inspect", "--issue", "9"],
      {
        cwd: process.cwd(),
        runner: fixture.runner,
      },
    );
    expect(inspected.data).toMatchObject({ currentState: "needs-triage" });

    const applied = await executeCommand(
      ["triage", "apply", "--issue", "9", "--state", "ready-for-agent"],
      { cwd: process.cwd(), runner: fixture.runner },
    );
    expect(applied.data).toMatchObject({
      from: "needs-triage",
      to: "ready-for-agent",
      labels: ["status:ready-for-agent"],
    });
    expect(fixture.labels()).toEqual(["status:ready-for-agent"]);
  });
});

describe("configured status label aliases", () => {
  const config = testConfig({
    lifecycle: {
      statusAliases: {
        ready: "ready-for-agent",
        blocked: "parked",
        fresh: "needs-triage",
      },
    },
  });

  it.each([
    { label: "ready", state: "ready-for-agent", next: "builder", stop: null },
    {
      label: "blocked",
      state: "parked",
      next: null,
      stop: "waiting on a human",
    },
  ])(
    "reads status:$label consistently in triage, status and routing",
    async ({ label, state, next, stop }) => {
      const { runner } = runnerFor([`status:${label}`], config);
      const environment = { cwd: process.cwd(), runner };
      await expect(
        executeCommand(["triage", "inspect", "--issue", "9"], environment),
      ).resolves.toMatchObject({
        data: { currentState: state },
      });
      await expect(
        executeCommand(["status", "9"], environment),
      ).resolves.toMatchObject({
        data: { state },
      });
      await expect(
        executeCommand(["status"], environment),
      ).resolves.toMatchObject({
        data: { lanes: [{ number: 9, state }] },
      });
      await expect(
        executeCommand(["operate", "next-state", "--issue", "9"], environment),
      ).resolves.toMatchObject({
        data: { current: state, next, stop },
      });
    },
  );

  it("triages an aliased source into only the aliased destination", async () => {
    const fixture = runnerFor(["type:bug", "status:fresh"], config);
    await expect(
      executeCommand(
        ["triage", "apply", "--issue", "9", "--state", "ready-for-agent"],
        { cwd: process.cwd(), runner: fixture.runner },
      ),
    ).resolves.toMatchObject({
      data: {
        from: "needs-triage",
        to: "ready-for-agent",
        labels: ["type:bug", "status:ready"],
      },
    });
    expect(fixture.labels()).toEqual(["type:bug", "status:ready"]);
  });

  it.each([
    ["triage", "inspect", "--issue", "9"],
    ["triage", "apply", "--issue", "9", "--state", "ready-for-agent"],
    ["status", "9"],
    ["status"],
    ["operate", "next-state", "--issue", "9"],
  ])(
    "fails closed on alias/canonical collisions through %j",
    async (...argv) => {
      const { runner } = runnerFor(
        ["status:ready", "status:ready-for-agent"],
        config,
      );
      await expect(
        executeCommand(argv, { cwd: process.cwd(), runner }),
      ).rejects.toMatchObject({
        outcome: { code: "MALFORMED" },
      });
      expect(
        runner.requests.some((request) => request.args?.includes("PUT")),
      ).toBe(false);
    },
  );

  it("reports fresh issues using the configured needs-triage label", async () => {
    const { runner } = runnerFor([], config);
    await expect(
      executeCommand(
        ["report", "--title", "Title", "--body", "Body", "--dry-run"],
        { cwd: process.cwd(), runner },
      ),
    ).resolves.toMatchObject({
      data: { request: { labels: ["status:fresh"] } },
    });
  });
});

describe("issue reports", () => {
  it("stamps the running CLI version", async () => {
    const fixture = runnerFor();

    const outcome = await executeCommand(
      [
        "report",
        "--title",
        "Report title",
        "--body",
        "Report body",
        "--dry-run",
      ],
      { cwd: process.cwd(), runner: fixture.runner },
    );

    expect(outcome.data).toMatchObject({
      request: {
        body: `## Report\n\nReport body\n\n_Reported through agent-pipeline v${CLI_VERSION}._`,
      },
    });
  });
});

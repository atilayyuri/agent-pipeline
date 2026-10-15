import { describe, expect, it } from "vitest";
import { CLI_VERSION } from "../src/cli-info.js";
import { executeCommand } from "../src/commands.js";
import { configToYaml } from "../src/config.js";
import { result, RoutingRunner, testConfig } from "./helpers.js";

const policySha = "a".repeat(40);

function runnerFor(labels: string[] = []) {
  const config = testConfig();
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

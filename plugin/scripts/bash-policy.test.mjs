import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  commonCommands,
  evaluateBashHook,
  evaluatePipelineArguments,
  roleCommands,
} from "./bash-policy.mjs";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const hook = join(root, "scripts", "enforce-bash.mjs");

function event(agentType, command) {
  return {
    hook_event_name: "PreToolUse",
    tool_name: "Bash",
    agent_type: agentType,
    tool_input: { command },
  };
}

test("only the operator can reset durable lane retry budgets", () => {
  assert.equal(commonCommands.has("retry reset"), false);
  for (const [role, commands] of Object.entries(roleCommands)) {
    assert.equal(commands.includes("retry reset"), false);
    assert.equal(
      evaluatePipelineArguments(
        ["retry", "reset", "--issue", "7", "--reason", "Fixed"],
        role,
      ).allowed,
      false,
    );
    assert.equal(
      evaluateBashHook(
        event(
          `agent-pipeline:${role}`,
          "agent-pipeline retry reset --issue 7 --reason Fixed",
        ),
      ).allowed,
      false,
    );
  }
});

const policyCases = [
  [
    "allows triager inspection",
    event("agent-pipeline:triager", "agent-pipeline triage inspect --issue 7"),
    true,
  ],
  [
    "allows triager application",
    event(
      "agent-pipeline:triager",
      "agent-pipeline triage apply --issue 7 --state ready-for-agent",
    ),
    true,
  ],
  [
    "denies direct gh",
    event("agent-pipeline:triager", "gh issue edit 7 --add-label ready"),
    false,
  ],
  [
    "denies git commit",
    event("agent-pipeline:triager", "git commit -am 'bypass'"),
    false,
  ],
  [
    "denies a wrong-role CLI command",
    event(
      "agent-pipeline:triager",
      "agent-pipeline ship enqueue --pr 4 --sha a",
    ),
    false,
  ],
  [
    "allows reviewer scope",
    event("agent-pipeline:reviewer", "agent-pipeline review scope --pr 4"),
    true,
  ],
  [
    "allows reviewer range check",
    event(
      "agent-pipeline:reviewer",
      "agent-pipeline review check --issue 4 --branch epic --base a --head b",
    ),
    true,
  ],
  [
    "denies builder range check",
    event(
      "agent-pipeline:builder",
      "agent-pipeline review check --issue 4 --branch epic --base a --head b",
    ),
    false,
  ],
  [
    "denies shell chaining",
    event("agent-pipeline:reviewer", "git status && gh pr merge 4"),
    false,
  ],
  [
    "denies newline chaining",
    event("agent-pipeline:reviewer", "git status\ngh pr merge 4"),
    false,
  ],
  [
    "allows builder verification",
    event(
      "agent-pipeline:builder",
      "agent-pipeline verify commands --output evidence.json",
    ),
    true,
  ],
  [
    "allows head-bound builder CI findings",
    event(
      "agent-pipeline:builder",
      "agent-pipeline build ci-findings --issue 7 --lane-nonce 11111111-1111-4111-8111-111111111111 --pr 4 --sha aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    ),
    true,
  ],
  [
    "denies builder CI findings to a reviewer",
    event(
      "agent-pipeline:reviewer",
      "agent-pipeline build ci-findings --issue 7 --lane-nonce 11111111-1111-4111-8111-111111111111 --pr 4 --sha aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    ),
    false,
  ],
  [
    "denies a repository CLI spoof",
    event(
      "agent-pipeline:builder",
      "./agent-pipeline verify commands --output evidence.json",
    ),
    false,
  ],
  [
    "denies git push",
    event("agent-pipeline:builder", "git push --force"),
    false,
  ],
  [
    "denies a policy bypass option",
    event(
      "agent-pipeline:builder",
      "agent-pipeline repository doctor --allow-dirty",
    ),
    false,
  ],
  [
    "denies a policy bypass assignment",
    event(
      "agent-pipeline:builder",
      "agent-pipeline repository doctor --allow-dirty=true",
    ),
    false,
  ],
  [
    "denies alternate policy configuration",
    event(
      "agent-pipeline:builder",
      "agent-pipeline build prepare --issue 4 --config weakened.yml",
    ),
    false,
  ],
  [
    "denies git output files",
    event("agent-pipeline:reviewer", "git diff --output=stolen.patch"),
    false,
  ],
  [
    "denies remote mutation suffixes",
    event(
      "agent-pipeline:reviewer",
      "git remote -v add attacker https://example.invalid/repo",
    ),
    false,
  ],
  [
    "allows shipper enqueue",
    event(
      "agent-pipeline:shipper",
      "agent-pipeline ship enqueue --pr 4 --sha aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    ),
    true,
  ],
  [
    "denies curl",
    event(
      "agent-pipeline:shipper",
      "curl -X POST https://api.github.com/repos/o/r/merges",
    ),
    false,
  ],
  [
    "does not govern main-thread Bash",
    event(undefined, "git commit -am 'not governed by plugin role hook'"),
    true,
  ],
];

for (const [name, input, expected] of policyCases) {
  test(name, () => {
    const decision = evaluateBashHook(input);
    assert.equal(decision.allowed, expected, decision.reason);
  });
}

test("hook exits 2 for malformed JSON", () => {
  const result = spawnSync(process.execPath, [hook], {
    input: "{not-json",
    encoding: "utf8",
  });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /malformed PreToolUse JSON input/);
});

test("hook exits 2 for malformed event", () => {
  const result = spawnSync(process.execPath, [hook], {
    input: "{}",
    encoding: "utf8",
  });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /Malformed Bash PreToolUse hook event/);
});

test("hook exits 2 for denied commands", () => {
  const result = spawnSync(process.execPath, [hook], {
    input: JSON.stringify(event("agent-pipeline:reviewer", "gh pr merge 4")),
    encoding: "utf8",
  });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /Blocked:/);
});

test("hook exits 0 for allowed commands", () => {
  const result = spawnSync(process.execPath, [hook], {
    input: JSON.stringify(
      event("agent-pipeline:reviewer", "agent-pipeline review scope --pr 4"),
    ),
    encoding: "utf8",
  });
  assert.equal(result.status, 0);
});

for (const command of [
  "agent-pipeline --help",
  "agent-pipeline -h",
  "agent-pipeline --version",
  "agent-pipeline -v",
  "agent-pipeline -V",
  "agent-pipeline verify --help",
  "agent-pipeline verify commands --help",
]) {
  test(`builder can discover command contracts: ${command}`, () => {
    const result = spawnSync(process.execPath, [hook], {
      input: JSON.stringify(event("agent-pipeline:builder", command)),
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
  });
}

test("managed epic lanes bind branch and range flags to the lane", () => {
  const base = "a".repeat(40);
  const head = "b".repeat(40);
  const environment = {
    AGENT_PIPELINE_ISSUE: "11",
    AGENT_PIPELINE_BRANCH: "agent-pipeline/issue-10-0123abcd",
    AGENT_PIPELINE_RANGE_BASE: base,
    AGENT_PIPELINE_RANGE_HEAD: head,
  };
  const review = (overrides) => {
    const flags = {
      "--issue": "11",
      "--branch": environment.AGENT_PIPELINE_BRANCH,
      "--base": base,
      "--head": head,
      ...overrides,
    };
    return [
      "review",
      "post",
      ...Object.entries(flags).flat(),
      "--namespace",
      "source",
      "--verdict",
      "approve",
      "--summary",
      "ok",
    ];
  };
  const decide = (args, env = environment) =>
    evaluatePipelineArguments(args, "reviewer", env);
  assert.equal(decide(review({})).allowed, true, decide(review({})).reason);
  for (const [flag, value] of [
    ["--branch", "agent-pipeline/issue-10-ffffffff"],
    ["--base", head],
    ["--head", base],
  ]) {
    const decision = decide(review({ [flag]: value }));
    assert.equal(decision.allowed, false, flag);
    assert.equal(decision.reason, `${flag} must match the managed lane`);
  }
  assert.equal(
    decide(review({ "--base": head }), { AGENT_PIPELINE_ISSUE: "11" }).allowed,
    true,
  );
});

test("policy case inventory remains complete", () => {
  assert.equal(policyCases.length, 23);
});

import {
  triageApplySources,
  triageApplyTargets,
  triageApproveSources,
  triageApproveTargets,
} from "./lifecycle.js";

export { CLI_VERSION } from "./version.js";

const commandHelp: Readonly<Record<string, string>> = {
  status: "status [issue-or-pr-number]",
  onboard: "onboard [inspect]",
  init: "init [--output PATH] [--force] [--dry-run]",
  docs: "docs agents|operator|roadmap|readme",
  config: "config validate [--config PATH] [--schema] | config user [--schema]",
  board: "board [--project OWNER/NAME] [--phase PHASE] [--claims]",
  sweep:
    "sweep [--project OWNER/NAME] [--parked-days 1..365] [--dry-run]\nReports lanes with a lapsed claim or parked longer than the threshold (default 7 days), announcing each stranding once. Never merges, reruns, or dispatches.",
  decide:
    "decide next|list|show|record [--tier global|project] [options] | decide scope --portable true|false",
  handoff:
    "handoff capture --issue NUMBER | handoff seal --issue NUMBER --asserted-file PATH | handoff read --issue NUMBER | handoff claim --issue NUMBER --nonce HEX8",
  repository: "repository doctor [--config PATH] [--allow-dirty]",
  report: "report --title TITLE (--body TEXT | --body-file PATH) [--dry-run]",
  triage: `triage inspect --issue NUMBER
       agent-pipeline triage apply --issue NUMBER --state ${triageApplyTargets.join("|")} [--dry-run] (from ${triageApplySources.join("|")})
       agent-pipeline triage approve --issue NUMBER --state ${triageApproveTargets.join("|")} [--dry-run] (from ${triageApproveSources.join("|")}; human-only)`,
  "plan-epic":
    "plan-epic inspect|check --issue NUMBER | plan-epic propose --issue NUMBER (--plan-json JSON | --file PATH) [--dry-run] | plan-epic approve --issue NUMBER --digest DIGEST [--decision approve|reject] [--dry-run] (human-only)",
  "check-epic-plan": "check-epic-plan <epic-issue-number> [--dry-run]",
  epic: "epic materialize --epic NUMBER [--dry-run] (human-only; creates and links the approved plan's child issues)",
  plan: "plan validate --file PATH",
  claim:
    "claim acquire|release|status|renew --issue NUMBER [--pr NUMBER] [--lane-nonce UUID]",
  retry:
    "retry reset --issue NUMBER --reason TEXT [--dry-run] (human-only; resets both durable lane counters)",
  build:
    "build prepare|push --issue NUMBER --lane-nonce UUID [--pr NUMBER]\n       agent-pipeline build ci-findings --issue NUMBER --lane-nonce UUID --pr NUMBER --sha SHA\n       agent-pipeline build sync --issue NUMBER --lane-nonce UUID [--pr NUMBER] [--keep-conflicts|--continue]\n       agent-pipeline build commit --issue NUMBER --lane-nonce UUID --paths FILE1,FILE2 --message TEXT [--pr NUMBER]\n       agent-pipeline build open-pr --issue NUMBER --lane-nonce UUID --evidence PATH --title TEXT --body TEXT --deviations TEXT [--draft] [--dry-run]",
  verify:
    "verify commands --issue NUMBER --lane-nonce UUID [--pr NUMBER | --base SHA --branch NAME] [--name NAME] [--reading-digest DIGEST] (returns Git-owned data.output)\n       agent-pipeline verify write --pr NUMBER --evidence PATH --lane-nonce UUID [--summary TEXT] [--dry-run]\n       agent-pipeline verify write --issue NUMBER --evidence PATH --lane-nonce UUID [--summary TEXT] [--dry-run] (range evidence, posted on the issue)",
  review:
    "review scope --pr NUMBER [--namespace NAME] | review prepare --pr NUMBER --sha SHA\n       agent-pipeline review post --pr NUMBER --sha SHA --namespace NAME --verdict approve|request-changes --summary TEXT [--reading-digest DIGEST] [--dry-run]\n       Range shape (RANGE = --issue NUMBER --branch NAME --base SHA --head SHA, never with --pr):\n       agent-pipeline review scope RANGE [--namespace NAME] | review prepare RANGE | review check RANGE\n       agent-pipeline review post RANGE --namespace NAME --verdict approve|request-changes --summary TEXT [--reading-digest DIGEST] [--dry-run]",
  "heal-ci":
    "heal-ci <pr-number> | heal-ci inspect|rerun --pr NUMBER [options]",
  ship: "ship check|enqueue --pr NUMBER [--sha SHA] [--dry-run on enqueue]",
  deploy:
    "deploy check|record --pr NUMBER [--deployment-id ID] [--dry-run] (verifies external deployment; never deploys)",
  release:
    "release check|authorize --pr NUMBER [--deployment-id ID] [--decision authorize|revoke] [--dry-run] (authorization is human-only)",
  operate:
    "operate next-state [number | --issue NUMBER | --pr NUMBER]\n       agent-pipeline operate bind --issue NUMBER --pr NUMBER [--dry-run] (human-only; binds an operator-authored PR to its sole closing issue)\n       agent-pipeline operate run --issue NUMBER [--issue NUMBER ...] [--runtime claude|copilot] [--concurrency 1..8] [--max-steps 1..100] [--timeout-ms MS] [--worker-timeout-ms MS] [--max-ai-credits NUMBER] [--dry-run]\n       agent-pipeline operate inspect | operate recover --issue NUMBER\nDefaults: runtime claude, concurrency 1, max steps 12, lane timeout 3600000 ms (maximum 86400000), worker timeout 900000 ms. Copilot credit limits apply per worker and must be at least 30; omitted limits use repository spendLimits for builders/reviewers. Lane spend defaults to a 2000 AI credit cap.",
  agent:
    "agent run --role triager|planner|plan-checker|builder|reviewer|ci-healer|shipper (--issue NUMBER | --pr NUMBER) [--namespace NAME] [--runtime claude|copilot] [--model IDENTIFIER] [--effort high|xhigh|max] [--timeout-ms MS] [--max-ai-credits NUMBER] [--dry-run]\nRuns one routed stage using the supervisor's worktree and claim machinery. Default timeout: 900000 ms; maximum: 86400000 ms. Namespace is reviewer-only. Managed workers enforce a high-reasoning floor. Model and effort override user runtimePolicy for this stage only; omitted selections use the managed capable-model defaults. Credits are Copilot-only, bounded per worker, and must be at least 30. Omitted limits use repository spendLimits for builders/reviewers; an explicit flag overrides them. Missing role credentials are refused.",
  integration:
    "integration install --runtime claude|copilot [--scope user|project] [--dry-run]\nDefault scope: user. Installs only on explicit invocation and preserves unrelated configuration.",
};

export function renderHelp(command?: string): string {
  if (command !== undefined && commandHelp[command] !== undefined) {
    return [
      `Usage: agent-pipeline ${commandHelp[command]}`,
      "",
      "All deterministic outcomes use JSON for normal command execution.",
      "Use --dry-run on supported mutations to perform preconditions without writes.",
    ].join("\n");
  }
  const inventory = Object.entries(commandHelp)
    .map(([name, usage]) => `  ${name.padEnd(18)} ${usage}`)
    .join("\n");
  return [
    "agent-pipeline - deterministic AI-native development workflow CLI",
    "",
    "Usage: agent-pipeline <command> [options]",
    "       agent-pipeline --help",
    "       agent-pipeline --version",
    "",
    "Commands:",
    inventory,
    "",
    "Run 'agent-pipeline <command> --help' for command-specific usage.",
  ].join("\n");
}

export const CLI_VERSION = "0.1.1";

const commandHelp: Readonly<Record<string, string>> = {
  status: "status [issue-or-pr-number]",
  onboard: "onboard [inspect]",
  init: "init [--output PATH] [--force] [--dry-run]",
  docs: "docs agents|operator|roadmap|readme",
  config: "config validate [--config PATH] [--schema] | config user [--schema]",
  board: "board [--project OWNER/NAME] [--phase PHASE] [--claims]",
  decide:
    "decide next|list|show|record [--tier global|project] [options] | decide scope --portable true|false",
  handoff:
    "handoff capture --issue NUMBER | handoff seal --issue NUMBER --asserted-file PATH | handoff read --issue NUMBER",
  repository: "repository doctor [--config PATH] [--allow-dirty]",
  report: "report --title TITLE (--body TEXT | --body-file PATH) [--dry-run]",
  triage: "triage <issue-number> [--state STATE] [--dry-run]",
  "plan-epic":
    "plan-epic <epic-issue-number> --file PATH | plan-epic approve --issue NUMBER --digest DIGEST",
  "check-epic-plan": "check-epic-plan <epic-issue-number> [--dry-run]",
  plan: "plan validate --file PATH",
  claim:
    "claim acquire|release|status|renew --issue NUMBER [--pr NUMBER] [--lane-nonce UUID]",
  build:
    "build <issue-number> | build prepare|open-pr --issue NUMBER [options]",
  verify:
    "verify commands --issue NUMBER --lane-nonce UUID | verify write --pr NUMBER --evidence PATH --lane-nonce UUID",
  review:
    "review <pr-number> [namespace] | review scope|post --pr NUMBER [options]",
  "heal-ci":
    "heal-ci <pr-number> | heal-ci inspect|rerun --pr NUMBER [options]",
  ship: "ship <pr-number> | ship check|enqueue --pr NUMBER [--dry-run]",
  deploy: "deploy check|record --pr NUMBER [options]",
  release: "release check|authorize --pr NUMBER [options]",
  operate: "operate [issue-or-pr-number] | operate next-state [number]",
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

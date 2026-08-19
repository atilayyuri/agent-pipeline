#!/usr/bin/env python3
import argparse
import json
import re
import subprocess
import sys
import urllib.parse
from pathlib import Path
from typing import Any


def fail(code: str, message: str, exit_code: int) -> None:
    print(message, file=sys.stderr)
    print(json.dumps({"ok": False, "code": code, "message": message}))
    raise SystemExit(exit_code)


def gh_json(endpoint: str) -> Any:
    result = subprocess.run(
        ["gh", "api", "--paginate", "--slurp", endpoint],
        check=False,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    if result.returncode != 0:
        raise RuntimeError(result.stderr.strip() or f"gh exited with {result.returncode}")
    pages = json.loads(result.stdout)
    if len(pages) == 1:
        return pages[0]
    return pages


def require_queue_from_adapter(path: Path) -> bool:
    text = path.read_text(encoding="utf-8")
    if "\t" in text or re.search(r"(?m)^\s*merge:\s*[&*]", text):
        raise ValueError("adapter merge policy must not use tabs or YAML aliases")
    match = re.search(r"(?ms)^merge:\s*\n(?P<body>(?:^[ ]+.*\n?)*)", text)
    if match is None:
        raise ValueError("adapter must contain a top-level merge block")
    values = re.findall(
        r"(?m)^  requireQueue:\s*(true|false)\s*(?:#.*)?$",
        match.group("body"),
    )
    if len(values) != 1:
        raise ValueError("adapter merge.requireQueue must occur exactly once")
    return values[0] == "true"


def flatten_rules(value: Any) -> list[dict[str, Any]]:
    if not isinstance(value, list):
        raise ValueError("GitHub branch rules response must be an array")
    if value and all(isinstance(item, list) for item in value):
        return [rule for page in value for rule in page]
    if any(not isinstance(item, dict) for item in value):
        raise ValueError("GitHub branch rules response contains an invalid rule")
    return value


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Validate GitHub enforcement installation"
    )
    parser.add_argument("--repo", required=True, help="OWNER/REPOSITORY")
    parser.add_argument("--root", default=".")
    parser.add_argument("--adapter", default=".agent-pipeline.yml")
    parser.add_argument("--checks", default=".github/required-checks.json")
    parser.add_argument(
        "--ruleset",
        default=".github/rulesets/default-branch.json",
    )
    args = parser.parse_args()

    if not re.fullmatch(r"[^/\s]+/[^/\s]+", args.repo):
        fail("INVALID_INPUT", "--repo must be OWNER/REPOSITORY", 2)
    root = Path(args.root).resolve()
    try:
        require_queue = require_queue_from_adapter(root / args.adapter)
        checks = json.loads((root / args.checks).read_text(encoding="utf-8"))
        ruleset = json.loads((root / args.ruleset).read_text(encoding="utf-8"))
    except (OSError, ValueError, json.JSONDecodeError) as error:
        fail("INSTALLATION_INVALID", str(error), 2)

    if checks.get("schemaVersion") != 1 or not isinstance(
        checks.get("checks"), list
    ):
        fail("INSTALLATION_INVALID", "unsupported required-check manifest", 2)
    merge_group_checks = [
        check for check in checks["checks"] if check.get("rulesetRequired") is True
    ]
    if not merge_group_checks or any(
        check.get("mergeGroup") is not True for check in merge_group_checks
    ):
        fail(
            "INSTALLATION_INVALID",
            "every ruleset-required check must execute for merge_group",
            2,
        )
    for check in merge_group_checks:
        context = check.get("context", "")
        if not isinstance(context, str) or context.startswith("REPLACE_"):
            fail("INSTALLATION_INVALID", "required check placeholders remain", 2)
        workflow = root / str(check.get("workflow", ""))
        try:
            text = workflow.read_text(encoding="utf-8")
        except OSError as error:
            fail("INSTALLATION_INVALID", str(error), 2)
        if re.search(r"(?m)^  merge_group:\s*$", text) is None:
            fail(
                "INSTALLATION_INVALID",
                f"{workflow} does not trigger on merge_group",
                2,
            )

    rules = ruleset.get("rules")
    if not isinstance(rules, list):
        fail("INSTALLATION_INVALID", "ruleset rules must be an array", 2)
    queue_rules = [rule for rule in rules if rule.get("type") == "merge_queue"]
    if require_queue != (len(queue_rules) == 1):
        fail(
            "INSTALLATION_INVALID",
            "adapter merge.requireQueue and ruleset merge_queue rule disagree",
            2,
        )
    status_rules = [
        rule for rule in rules if rule.get("type") == "required_status_checks"
    ]
    if len(status_rules) != 1:
        fail("INSTALLATION_INVALID", "ruleset requires one status-check rule", 2)
    actual_contexts = [
        check["context"]
        for check in status_rules[0]["parameters"]["required_status_checks"]
    ]
    expected_contexts = [check["context"] for check in merge_group_checks]
    if set(actual_contexts) != set(expected_contexts):
        fail(
            "INSTALLATION_INVALID",
            "ruleset contexts must exactly match merge-group-capable required checks",
            2,
        )

    try:
        repository_pages = gh_json(f"repos/{args.repo}")
        repository = (
            repository_pages[0]
            if isinstance(repository_pages, list)
            else repository_pages
        )
        default_branch = repository["default_branch"]
        branch = urllib.parse.quote(default_branch, safe="")
        active_rules = flatten_rules(
            gh_json(f"repos/{args.repo}/rules/branches/{branch}?per_page=100")
        )
    except (KeyError, RuntimeError, ValueError, json.JSONDecodeError) as error:
        code = (
            "PARKED_MERGE_QUEUE_UNAVAILABLE"
            if require_queue
            else "GITHUB_UNAVAILABLE"
        )
        fail(code, f"cannot verify active GitHub rules: {error}", 3)

    if require_queue and not any(
        rule.get("type") == "merge_queue" for rule in active_rules
    ):
        fail(
            "PARKED_MERGE_QUEUE_UNAVAILABLE",
            f"merge queue is required but not active for {default_branch}",
            3,
        )
    live_status_rules = [
        rule for rule in active_rules if rule.get("type") == "required_status_checks"
    ]
    if not live_status_rules:
        fail(
            "INSTALLATION_INVALID",
            "default branch does not expose an active required-status-check rule",
            3,
        )
    live_contexts = {
        check.get("context")
        for rule in live_status_rules
        for check in rule.get("parameters", {}).get("required_status_checks", [])
    }
    if live_contexts != set(expected_contexts):
        fail(
            "INSTALLATION_INVALID",
            "active GitHub status checks do not match merge-group-capable manifest checks",
            3,
        )

    print(
        json.dumps(
            {
                "ok": True,
                "code": "INSTALLATION_VALID",
                "repository": args.repo,
                "defaultBranch": default_branch,
                "mergeQueueRequired": require_queue,
                "mergeGroupChecks": expected_contexts,
            },
            sort_keys=True,
        )
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())

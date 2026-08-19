#!/usr/bin/env python3
import argparse
import json
import re
import subprocess
import sys
import urllib.parse
from pathlib import Path

EXPECTED_STATUS_LABELS = [
    "status:needs-triage",
    "status:ready-for-human",
    "status:ready-for-agent",
    "status:claimed",
    "status:planned",
    "status:building",
    "status:review",
    "status:repair",
    "status:ci-healing",
    "status:ready-to-ship",
    "status:merge-queued",
    "status:merged",
    "status:parked",
]
REQUIRED_TAXONOMY = {
    "type": [
        "type:bug",
        "type:feature",
        "type:maintenance",
        "type:architecture",
        "type:epic",
    ],
    "priority": ["priority:p0", "priority:p1", "priority:p2", "priority:p3"],
    "review": [
        "review:required",
        "review:changes-requested",
        "review:human-required",
    ],
}


def run_gh(arguments: list[str], *, capture: bool = False) -> str:
    result = subprocess.run(
        ["gh", *arguments],
        check=False,
        stdout=subprocess.PIPE if capture else None,
        stderr=None,
        text=True,
    )
    if result.returncode != 0:
        raise RuntimeError(f"gh exited with status {result.returncode}")
    return result.stdout if capture else ""


def load_manifest(path: Path) -> list[dict[str, str]]:
    value = json.loads(path.read_text(encoding="utf-8"))
    if set(value) != {"schemaVersion", "labels"} or value["schemaVersion"] != 1:
        raise ValueError("unsupported label manifest")
    labels = value["labels"]
    if not isinstance(labels, list) or not labels:
        raise ValueError("labels must be a non-empty array")

    names: set[str] = set()
    ordered_names: list[str] = []
    for label in labels:
        if not isinstance(label, dict) or set(label) != {"name", "color", "description"}:
            raise ValueError("each label requires only name, color, and description")
        if not isinstance(label["name"], str) or not label["name"].strip():
            raise ValueError("label names must be non-empty strings")
        if label["name"] in names:
            raise ValueError(f"duplicate label: {label['name']}")
        names.add(label["name"])
        ordered_names.append(label["name"])
        if not re.fullmatch(r"[0-9A-Fa-f]{6}", label["color"]):
            raise ValueError(f"invalid color for {label['name']}")
        if not isinstance(label["description"], str) or len(label["description"]) > 100:
            raise ValueError(f"invalid description for {label['name']}")

    actual_statuses = [
        name for name in ordered_names if name.startswith("status:")
    ]
    if actual_statuses != EXPECTED_STATUS_LABELS:
        raise ValueError("status labels do not match the supported lifecycle taxonomy")
    for group, expected in REQUIRED_TAXONOMY.items():
        actual = [
            name for name in ordered_names if name.startswith(f"{group}:")
        ]
        if actual != expected:
            raise ValueError(f"{group} labels do not match the required taxonomy")
    return labels


def main() -> int:
    parser = argparse.ArgumentParser(description="Apply the agent-pipeline label manifest")
    parser.add_argument("--repo", required=True, help="OWNER/REPOSITORY")
    parser.add_argument("--manifest", default=".github/labels.json")
    args = parser.parse_args()

    if not re.fullmatch(r"[^/\s]+/[^/\s]+", args.repo):
        raise ValueError("--repo must be OWNER/REPOSITORY")
    labels = load_manifest(Path(args.manifest))
    pages = json.loads(
        run_gh(
            ["api", "--paginate", "--slurp", f"repos/{args.repo}/labels?per_page=100"],
            capture=True,
        )
    )
    existing = {label["name"] for page in pages for label in page}

    for label in labels:
        fields = [
            "-f",
            f"color={label['color'].lower()}",
            "-f",
            f"description={label['description']}",
        ]
        if label["name"] in existing:
            encoded = urllib.parse.quote(label["name"], safe="")
            run_gh(
                [
                    "api",
                    "--method",
                    "PATCH",
                    f"repos/{args.repo}/labels/{encoded}",
                    "-f",
                    f"new_name={label['name']}",
                    *fields,
                ]
            )
        else:
            run_gh(
                [
                    "api",
                    "--method",
                    "POST",
                    f"repos/{args.repo}/labels",
                    "-f",
                    f"name={label['name']}",
                    *fields,
                ]
            )
    print(f"Applied {len(labels)} labels to {args.repo}.")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, ValueError, json.JSONDecodeError, RuntimeError) as error:
        print(f"label bootstrap failed: {error}", file=sys.stderr)
        sys.exit(1)

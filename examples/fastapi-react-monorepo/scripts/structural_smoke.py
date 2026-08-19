#!/usr/bin/env python3
import ast
import json
import sys
import tomllib
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]

REQUIRED_FILES = [
    ".agent-pipeline.yml",
    "Makefile",
    "backend/Dockerfile",
    "backend/.dockerignore",
    "backend/.python-version",
    "backend/app/main.py",
    "backend/pyproject.toml",
    "backend/tests/test_health.py",
    "backend/uv.lock",
    "compose.yml",
    "frontend/Dockerfile",
    "frontend/.dockerignore",
    "frontend/.node-version",
    "frontend/eslint.config.js",
    "frontend/index.html",
    "frontend/nginx.conf",
    "frontend/package.json",
    "frontend/pnpm-lock.yaml",
    "frontend/src/App.test.tsx",
    "frontend/src/App.tsx",
    "frontend/src/main.tsx",
    "frontend/tsconfig.json",
    "frontend/vite.config.ts",
]


def require(condition: bool, message: str) -> None:
    if not condition:
        raise ValueError(message)


def read(relative: str) -> str:
    return (ROOT / relative).read_text(encoding="utf-8")


def main() -> int:
    missing = [path for path in REQUIRED_FILES if not (ROOT / path).is_file()]
    require(not missing, f"missing reference files: {missing}")

    backend = tomllib.loads(read("backend/pyproject.toml"))
    require(backend["project"]["dependencies"], "backend dependencies must be pinned")
    require(
        all("==" in dependency for dependency in backend["project"]["dependencies"]),
        "backend runtime dependencies must use exact versions",
    )
    ast.parse(read("backend/app/main.py"), filename="backend/app/main.py")
    ast.parse(read("backend/tests/test_health.py"), filename="backend/tests/test_health.py")
    require('"/healthz"' in read("backend/app/main.py"), "backend health endpoint is missing")

    frontend = json.loads(read("frontend/package.json"))
    for section in ("dependencies", "devDependencies"):
        require(
            all(not version.startswith(("^", "~", ">", "<", "*")) for version in frontend[section].values()),
            f"frontend {section} must use exact versions",
        )
    for script in ("build", "lint", "test", "typecheck"):
        require(script in frontend["scripts"], f"frontend script is missing: {script}")
    require("lockfileVersion:" in read("frontend/pnpm-lock.yaml"), "frontend lockfile is invalid")

    require("HEALTHCHECK" in read("backend/Dockerfile"), "backend container health check is missing")
    require("HEALTHCHECK" in read("frontend/Dockerfile"), "frontend container health check is missing")
    require("/healthz" in read("frontend/nginx.conf"), "frontend health endpoint is missing")
    require("backend:" in read("compose.yml"), "compose backend service is missing")
    require("frontend:" in read("compose.yml"), "compose frontend service is missing")

    adapter = read(".agent-pipeline.yml")
    for command in ("backend-ci:", "frontend-ci:", "structural-smoke:"):
        require(command in adapter, f"adapter command is missing: {command}")
    require("requireQueue: true" in adapter, "reference adapter must require merge queue")

    print("Reference monorepo structural smoke validation passed.")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (KeyError, OSError, ValueError, json.JSONDecodeError, tomllib.TOMLDecodeError) as error:
        print(f"structural smoke validation failed: {error}", file=sys.stderr)
        sys.exit(1)

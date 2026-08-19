SHELL := /usr/bin/env bash
.SHELLFLAGS := -Eeuo pipefail -c
export PYTHONDONTWRITEBYTECODE := 1

.PHONY: install format-check lint typecheck test build verify backend-ci frontend-ci structural-smoke container-build up down smoke-api smoke-web

install:
	uv sync --project backend --frozen
	pnpm --dir frontend --ignore-workspace install --frozen-lockfile

format-check:
	cd backend && uv run ruff format --no-cache --check .
	pnpm --dir frontend exec prettier --check .

lint:
	cd backend && uv run ruff check --no-cache .
	pnpm --dir frontend lint

typecheck:
	cd backend && uv run mypy --cache-dir=/dev/null app tests
	pnpm --dir frontend typecheck

test:
	cd backend && uv run pytest -p no:cacheprovider
	pnpm --dir frontend test

build:
	pnpm --dir frontend build

backend-ci:
	uv sync --project backend --frozen
	cd backend && uv run ruff format --no-cache --check .
	cd backend && uv run ruff check --no-cache .
	cd backend && uv run mypy --cache-dir=/dev/null app tests
	cd backend && uv run pytest -p no:cacheprovider

frontend-ci:
	pnpm --dir frontend --ignore-workspace install --frozen-lockfile
	pnpm --dir frontend lint
	pnpm --dir frontend typecheck
	pnpm --dir frontend test
	pnpm --dir frontend build

structural-smoke:
	python3 scripts/structural_smoke.py

container-build:
	docker compose -f compose.yml build

verify: structural-smoke backend-ci frontend-ci

up:
	docker compose -f compose.yml up --build --detach --wait

down:
	docker compose -f compose.yml down --remove-orphans

smoke-api:
	curl --fail --silent --show-error "$${API_HEALTH_URL:-http://127.0.0.1:8000/healthz}"

smoke-web:
	curl --fail --silent --show-error "$${WEB_HEALTH_URL:-http://127.0.0.1:8080/healthz}"

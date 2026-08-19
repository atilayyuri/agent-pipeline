<!-- prettier-ignore-start -->

# FastAPI and React reference monorepo

This is a minimal runnable target repository fixture.
It contains a typed FastAPI service, a React and Vite application, unit tests, linting, container builds, health endpoints, locked dependencies, and a stack-agnostic pipeline adapter.

## Offline structural smoke

The structural smoke validator uses only the Python standard library.
It verifies required files, parses Python, TOML, and JSON, checks exact dependency pins, confirms lockfiles and health endpoints, and checks adapter task coverage.

```bash
make structural-smoke
```

## Full local verification

Install Python 3.12 or newer, `uv` 0.11.21, Node.js 24, and pnpm 10.33.0.
Then run:

```bash
make install
make verify
```

`make verify` runs backend formatting, linting, strict mypy, pytest, frontend ESLint, TypeScript, Vitest, and the production Vite build.

## Containers and live health

Docker Compose builds both services from their checked-in lockfiles.

```bash
make container-build
make up
make smoke-api
make smoke-web
make down
```

The API health endpoint is `http://127.0.0.1:8000/healthz`.
The web health endpoint is `http://127.0.0.1:8080/healthz`.

## Pipeline use

Copy `.agent-pipeline.yml`, `CLAUDE.md`, and the task runner patterns into a target repository.
Replace actors and observed GitHub check contexts before activation.
The example requires merge queue and must remain parked until installation validation confirms that GitHub has an active merge-queue rule.

<!-- prettier-ignore-end -->

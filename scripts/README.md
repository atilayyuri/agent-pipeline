# Documentation checks

Run `pnpm docs:check` for the focused regression tests and documentation scan.
It also runs first in `pnpm validate`, so the existing required CI integrity job fails on documentation drift.

The scanner uses Git's NUL-delimited tracked-file inventory, checks every `.md` file, and fails on an empty inventory or empty operator-document scope.
It parses CommonMark/GFM with the existing Prettier Markdown parser.
Inline links, images, and reference definitions resolve from the containing document; `/`-prefixed links resolve from the repository root.
URL schemes and protocol-relative URLs are external and are not fetched.
Queries and fragments are removed before checking the filesystem target; heading anchors are not validated.
Code blocks, inline-code examples of links, and HTML comments are not Markdown links.
Missing or unreadable sources, invalid URL encoding, escaping paths, and escaping symlinks fail the check.

Backticked paths in `OPERATOR.md`, `README.md`, `AGENTS.md`, and every Markdown file under `plugin/` resolve from the repository root.
Paths containing `/`, dotted filenames, and dotfiles are recognized; prefix ambiguous bare names with `./`.
Globs must match at least one existing path.
Absolute/home paths, URLs, CLI commands/options, parameterized placeholders, versions, and explicitly listed API field names are not repository pointers.
The exact-name exceptions in `check-docs.mjs` document optional runtime artifacts and target-repository installation examples, with file-specific scopes where applicable.
They do not suppress Markdown links or entire directories.
The scan reports how many such exceptions it encountered.

Builders must keep operator-facing documentation aligned with behavioral changes, and reviewers must request changes when the required updates are missing.
This is a semantic review responsibility; successful path checks alone cannot prove the prose is current.

## Machine-local path checks

Run `pnpm leaks:check` for the fixture-repository tests and the
`scripts/check-leaks.mjs` scanner. Both `pnpm validate` and the changed-files path
of `pnpm validate:local` run it immediately after `docs:check`.
The scanner uses `git ls-files -z` to scan the whole tracked tree, regardless of
file extension or which files changed, including code fences and source code.
It reports every match as `path:line: <shape>` and exits nonzero on matches.

The shapes are `macOS home path` (the `/Users/` prefix, a username and a trailing
slash), `Linux home path` (the `/home/` prefix, a username and a trailing slash),
and `Windows profile path` (a drive letter, `Users`, a username and a trailing
separator, using forward slashes or backslashes). Escaped backslashes in source
strings are detected too. A Windows drive path inside a `file:` URL is a Windows
match, not a macOS match. Drive letters must start at a non-letter boundary;
a macOS home path after a scheme or hostname keeps its macOS classification.
Temporary paths are outside this guard's scope.

Files containing a NUL byte are treated as binary and skipped; the summary
reports their count, including when text matches fail the scan. An empty tracked
inventory, a failed Git inventory command or an unreadable tracked file fails
closed. Untracked and ignored files are not scanned.

Exceptions in `scripts/check-leaks.mjs` must specify an exact matched string,
one exact repository-relative file and a written reason, never directories or
globs. The only initial exception is the `/Users/` prefix followed by `you/`,
scoped to `docs/operations/managed-runtime.md` for its deliberate launchd plist
placeholder. The scanner's summary counts applied exceptions. Test fixtures are
created beneath the test process's working directory and removed afterward;
their path examples are assembled at runtime so no extra exceptions are needed.
The Markdown check's treatment of absolute paths is unchanged.

## Validation routing and timing

`pnpm validate:local` is the builder adapter command. Run it through
`agent-pipeline verify commands`, which supplies the trusted changed-file
inventory, including through credential-scoped execution. Without the variable,
it reports a fallback and runs the complete `pnpm validate` for compatibility
with older installed CLIs; malformed or empty inventories still fail. It always runs
documentation, whole-tree home-path checks, format, lint, typecheck, selector
regressions and plugin tests.
CLI source/test changes use Vitest's related-test graph, with built-CLI
integration tests included explicitly for source edits. Documentation-only
changes need no CLI tests. Deleted or unmapped code, shared fixtures and global
inputs fall back to the full CLI suite. See [the operator guide](../OPERATOR.md#local-verification-and-required-ci)
for the local/CI boundary.

`pnpm test:validation` covers routing, absent-inventory full validation, fail-closed
malformed inputs, failure propagation and
complete registration of the split delivery suites. Both local and full
validation include the unit regressions; full validation also runs a real local
verification, reports its duration against the three-minute target without
making it a CI gate, and checks the selected test-file inventory. The
end-to-end check retains a 900-second safety timeout.
On machines with at least six available CPUs, it benchmarks a CLI source edit
and asserts that every built-CLI integration suite ran. Smaller runners benchmark
a narrow CLI test edit to avoid duplicating all integrations before the full
test step. The full `pnpm validate` remains the required CI command,
including every CLI test and the build.

Both validators print per-step durations and write JSON timing reports under
the ignored `packages/cli/test/.work/` directory. Full validation also records
the ten slowest test files, test counts and machine details. Delivery suites
share definitions in `packages/cli/test/delivery-suites.ts` and register once
each in small integration-test entrypoints so Vitest's workers can execute
them in parallel without sharing per-test state. Workers are capped at six and
at the machine's available CPU parallelism.

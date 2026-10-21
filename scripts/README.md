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

## Secret scanning

The repository's `Secret scan` CI job runs on pull requests, merge groups and
pushes to `main`. It downloads gitleaks v8.30.1 for Linux x64 directly from its
official release and checks the pinned SHA-256 before extracting or running it.
The job has only `contents: read`; its actions are pinned to full commit SHAs.
`Required CI / Aggregate required checks` depends on both integrity and the
scan, so a failed or skipped scan cannot produce a passing aggregate.

`scripts/secret-scan-range.mjs` resolves pull requests and merge groups from the
merge base of the event's base/head commits through the immutable event head.
Pushes use the exact `before..after` range, including force pushes. Full history
is checked out, and a missing/zero SHA, unresolvable commit or merge base,
mismatched checkout or empty range fails with an `::error::` annotation. There
is no fallback to a clean scan. The scan examines committed diffs throughout the
range, including intermediate commits, not just the final tree. It does not
scan uncommitted or ignored files or re-scan all historical commits on every run.

Gitleaks runs with `--redact=100`. Read a finding's rule ID, file, line and
commit to locate it; never paste the matched value into logs, issues or review
comments. A real credential must be revoked/rotated through the approved secret
provider, not merely removed from the latest tree. Findings use exit 42 and
produce a "found potential secrets" annotation. Every other nonzero exit is
reported as a tool failure, not a clean result; only exit 0 passes.

There is no `.gitleaks.toml`: the operator's checksum-verified v8.30.1
full-history scan at `2efc7ca` scanned 353 commits with no findings. Add this
optional file only after a full-history `gitleaks git --redact=100` scan actually
reports a confirmed non-secret. Keep the default rules enabled and require
**both** one exact, anchored repository-relative file and one exact, anchored
matched pattern per entry, with a comment explaining why it is not a secret:

```toml
[extend]
useDefault = true

[[allowlists]]
# This exact documentation placeholder is not an issued credential.
condition = "AND"
paths = ['''^docs/example\.md$''']
regexTarget = "match"
regexes = ['''^EXAMPLE_ONLY_NONCREDENTIAL$''']
```

Replace those illustrative values with the actual exact file and non-secret
match; escape regex metacharacters. Do not allowlist directories, broad token
shapes or entire rules. Re-run the full-history redacted scan and verify that
the exception does not suppress the same pattern in another file.

`pnpm test:secret-scan` runs range-resolution and workflow regressions, including
diverged histories, unavailable bases, empty ranges, checksum-failure
propagation and scanner exit handling. Both local and full validation include
these tests; they do not download the released scanner or replace live CI.
For the manual end-to-end check, an authorized operator can open a throwaway
pull request containing a realistic, non-issued fake token, confirm `Secret
scan` fails with redacted output, then close it without merging. It must leave
no commit on `main`.

## Validation routing and timing

`pnpm validate:local` is the builder adapter command. Run it through
`agent-pipeline verify commands`, which supplies the trusted changed-file
inventory, including through credential-scoped execution. Without the variable,
it reports a fallback and runs the complete `pnpm validate` for compatibility
with older installed CLIs; malformed or empty inventories still fail. It always runs
documentation, whole-tree home-path checks, secret-scan regressions, format, lint, typecheck, selector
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

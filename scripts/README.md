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

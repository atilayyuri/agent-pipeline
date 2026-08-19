<!-- prettier-ignore-start -->

# Target repository GitHub bootstrap

## Prerequisites

- A published pipeline workflow commit SHA and matching exact CLI version.
- Repository administration access.
- `gh auth status` succeeds against the target GitHub host.
- CODEOWNERS teams already exist and have repository access.
- The repository default branch and merge strategy are known.

## Install repository files

Copy the target templates into the repository:

```bash
set -Eeuo pipefail
cp -R templates/github/ISSUE_TEMPLATE target/.github/
cp -R templates/github/workflows target/.github/
cp templates/github/CODEOWNERS target/.github/CODEOWNERS
cp templates/github/PULL_REQUEST_TEMPLATE.md target/.github/PULL_REQUEST_TEMPLATE.md
cp templates/github/labels.json target/.github/labels.json
cp templates/github/bootstrap-labels.py target/.github/bootstrap-labels.py
cp templates/github/required-checks.json target/.github/required-checks.json
cp templates/github/validate-installation.py target/.github/validate-installation.py
mkdir -p target/.github/rulesets
cp templates/github/rulesets/default-branch.json target/.github/rulesets/default-branch.json
cp examples/fastapi-react-monorepo/.agent-pipeline.yml target/.agent-pipeline.yml
cp examples/fastapi-react-monorepo/CLAUDE.md target/CLAUDE.md
```

Perform the copy from a trusted, versioned checkout of this distribution repository.
Do not run bootstrap from pull request code.
`templates/github/distribution-workflows/plugin-contract-integrity.yml` is for this distribution repository and must not be copied into an ordinary target repository.

Replace every `replace-me`, team placeholder, all-zero workflow SHA, example CLI version, default branch, task command, path, required check, health check, and release environment.
Validate the adapter before enabling branch enforcement.

## Bootstrap labels

The target `.github/labels.json` is the authoritative desired label manifest.
Its `status:*` entries must exactly match the CLI-exported `lifecycleStates` order.
The distribution integrity workflow validates this relationship and the required type, priority, and review taxonomies against the built CLI.
`review:*` labels are routing signals only.
They never replace SHA-bound verdict artifacts or authorize merge.
Apply it with the supplied deterministic bootstrap script:

```bash
set -Eeuo pipefail
python3 .github/bootstrap-labels.py \
  --repo OWNER/REPOSITORY \
  --manifest .github/labels.json
```

The script creates or updates listed labels and returns nonzero on partial application.
It never deletes unrelated labels.

## Configure environments

Create `control-plane-approval` with required human reviewers.
Enable prevention of self-review where available.
Do not add secrets to this environment.

Create a separate `production-release` environment for production authorization.
Restrict its deployment branches or tags and store production secrets only there.
Production deployment must not start merely because a pull request merged.

## Install and observe workflows

Commit the caller workflows before activating required status checks.
Run them on a test pull request and a merge-queue test entry.
Record the exact GitHub check context names shown in the checks UI.
Copy those names into both `.github/required-checks.json` and `.github/rulesets/default-branch.json`.

The `pull_request_target` control-plane and PR-policy workflows must remain metadata-only.
Never add checkout, build, package installation, or execution of pull request content to those callers.
The base-policy scope caller checks out only the immutable base SHA and delegates scope authority to the pinned pipeline CLI.

If the CLI package is private, create `PIPELINE_REGISTRY_TOKEN` as an Actions secret with read-only package access.
Omit the secret mapping for a public package.

## Configure CODEOWNERS

Replace all placeholder teams in `.github/CODEOWNERS`.
Ensure control-plane paths are owned by humans who are independent from autonomous builders.
Enable required CODEOWNERS review and stale-review dismissal in the default-branch ruleset.

The environment approval check does not count as a pull request review.
The `GITHUB_TOKEN` cannot provide the required protected approval and the workflows do not attempt to make it do so.

## Configure the default-branch ruleset

Start from `templates/github/rulesets/default-branch.json`.
Replace each required-check placeholder with the observed check context.
Review the payload before applying it with the repository rulesets API or GitHub settings UI.

Require:

- pull requests for all changes;
- one or more approving reviews;
- CODEOWNERS review;
- approval from someone other than the last pusher;
- stale review dismissal;
- resolved review conversations;
- strict required checks on the latest base;
- required adapter and aggregate CI checks that execute for both `pull_request` and `merge_group`;
- blocked deletion and force pushes;
- no autonomous actor in a bypass list.

Keep the ruleset payload as reviewed infrastructure configuration.
Repository and organization ruleset APIs require administration permission and may vary by GitHub plan.
Control-plane approval, base-policy scope, SHA-bound evidence, and PR body policy are pre-queue gates.
Do not add their `pull_request_target`-only contexts to merge-queue status requirements because they cannot report on a merge-group SHA.
The shipper must verify those gates through the CLI before queue entry.

## Configure merge queue

Enable merge queue for the default branch when the repository plan supports it.
Choose squash merge unless target policy requires another non-bypass method.
Set bounded queue size and wait time that fit CI capacity.
Require the live merge-group checks rather than relying only on pull request checks.

The adapter and required-CI caller templates include `merge_group`.
`.github/required-checks.json` identifies which checks are allowed in the branch ruleset.
Every check with `rulesetRequired: true` must also have `mergeGroup: true`.
Test the exact required-check set because GitHub will stall a queue entry when any required context is absent.

The evidence template is a reusable caller for the trusted builder workflow that produced the artifact.
Builder automation passes the artifact-producing run ID, source conclusion, and exact pull request head SHA.
Evidence remains a required CLI ship gate but is not a merge-group status check because merge groups have a different synthetic SHA.

Invoke it after the builder job uploads `verification-evidence`:

```yaml
validate-evidence:
  needs: produce_evidence
  if: always()
  uses: ./.github/workflows/evidence-validation.yml
  with:
    expected_sha: ${{ github.event.pull_request.head.sha }}
    pipeline_version: 1.0.0
    source_conclusion: ${{ needs.produce_evidence.result }}
    source_event_name: ${{ github.event_name }}
    source_run_id: ${{ github.run_id }}
  secrets:
    registry_token: ${{ secrets.PIPELINE_REGISTRY_TOKEN }}
```

The shipper may request auto-merge or queue entry after all gates pass.
It must not use an administrative merge or bypass endpoint.
`GITHUB_TOKEN` cannot supply the independent review or environment approval needed to reach queue entry.

After applying the ruleset, validate the live installation:

```bash
set -Eeuo pipefail
python3 .github/validate-installation.py --repo OWNER/REPOSITORY
```

The validator reads `merge.requireQueue` from the adapter, checks local workflow and ruleset consistency, queries active default-branch rules through local `gh`, and verifies the exact merge-group-capable check set.
If merge queue is required but GitHub does not expose an active `merge_queue` rule, it exits nonzero with `PARKED_MERGE_QUEUE_UNAVAILABLE`.
Do not change the adapter to bypass that result unless a human approves a control-plane policy change.

## Verify installation

Success requires all of the following:

1. Adapter validation succeeds for the committed adapter and exact pipeline version.
2. A normal code-only pull request skips the human control-plane environment but passes enforcement.
3. A protected-path pull request waits for an authorized environment reviewer and a CODEOWNERS review.
4. A malformed title, missing section, or undisclosed deviation fails PR policy.
5. The trusted builder workflow produces an artifact bound to the pull request head SHA and invokes the evidence caller.
6. Evidence from an older SHA or workflow run is rejected.
7. A failed, cancelled, skipped, or unknown required dependency fails aggregation.
8. A merge-queue test produces every required check on `merge_group`.
9. Merging does not expose production without the separate release authorization.
10. Installation validation returns `INSTALLATION_VALID` against active GitHub rules.

## Upgrade

Upgrade the reusable workflow commit SHA and exact CLI version in one reviewed pull request.
Treat the upgrade as a control-plane change.
Run adapter validation, contract integrity, pull request policy, evidence validation, and a merge-queue test before merging.
Update required check contexts if workflow or job names changed.

## Rollback

Revert both the workflow SHA and CLI version to their last compatible pair.
Do not keep a new workflow with an old contract or the reverse.
Rerun all gates on the rollback commit because prior evidence and approvals are bound to an older SHA.

<!-- prettier-ignore-end -->

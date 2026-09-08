<!-- prettier-ignore-start -->

# GitHub enforcement operations

## Trust model

GitHub owns shared workflow state.
Reusable workflows validate repository policy but do not replace branch protection, CODEOWNERS, environment reviewers, or the merge queue.
All workflow decisions fail closed on malformed, incomplete, stale, or unknown input.

Pull request text and changed files are untrusted.
The `pull_request_target` callers only inspect GitHub metadata and never check out or execute pull request code.
Workflows that execute repository code use `pull_request` or `merge_group`, read-only credentials, and an immutable SHA.

## Authentication

### Local `gh`

Unscoped manual commands can use the credentials reported by `gh auth status`.
Managed workers require explicit role credential references, validate the authenticated actor, and isolate Git/GitHub transport without switching the global login.
Guarded branch publication requires scoped credentials so the Git transport cannot silently use a different saved identity.
See [managed runtime operations](managed-runtime.md) for setup and runtime limits.
The authenticated human or service account supplies the authority for each operation.
Repository bootstrap requires repository administration access for rulesets and environments, repository write access for labels and files, and `read:org` when team membership must be resolved.

Prefer a fine-grained token limited to the target repository when browser-based `gh` authentication is not suitable.
Never store a local token in the adapter, workflow YAML, evidence, or shell history.

### Actions `GITHUB_TOKEN`

Each reusable workflow declares its minimum permissions.
The caller cannot elevate a called workflow beyond the caller's own permission ceiling.

| Surface                       | Required permissions                    |
| ----------------------------- | --------------------------------------- |
| Adapter validation            | `contents: read`, `packages: read`      |
| Control-plane detection       | `pull-requests: read`                   |
| Evidence validation           | `actions: read`, `contents: read`, `packages: read` |
| Pull request policy           | `pull-requests: read`                   |
| Base-policy scope             | `contents: read`, `packages: read`, `pull-requests: read` |
| Plugin and contract integrity | `contents: read`                        |
| Required CI aggregation       | none                                    |

`GITHUB_TOKEN` is not a human reviewer.
These workflows do not submit approving reviews, modify branch protection, bypass rulesets, or merge protected changes.
An approval of the `control-plane-approval` environment records an independent human gate, while a separate CODEOWNERS review satisfies pull request branch protection.
Configure both controls when protected files change.

## Secrets

`PIPELINE_REGISTRY_TOKEN` is optional for a private npm-compatible registry.
Grant read-only package access and pass it only to adapter and evidence validation callers.
The caller exposes it only to an `npm install --ignore-scripts` step and not to repository verification commands.
Public npm releases require no registry secret.

Do not give validation workflows cloud deployment credentials, personal access tokens, or repository write permissions.
Deployment and release secrets belong in separately protected environments and are unavailable until their human gates pass.

## Reusable workflow release boundary

Target callers pin two independent immutable values:

1. The full commit SHA in each reusable workflow `uses` reference.
2. The exact semantic version of `@ai-native-pipeline/cli`.

Publish and test these as one release boundary.
Record the compatible workflow commit SHA in the CLI release notes.
Do not point callers at a branch, mutable tag, version range, or `latest`.

The caller templates contain an all-zero workflow SHA and example CLI version.
They intentionally fail until bootstrap replaces both placeholders with a published, compatible release.

## Control-plane approval

Create a GitHub environment named `control-plane-approval`.
Configure required reviewers, prevent self-review when the repository plan supports it, and restrict administration bypass according to organizational policy.
Do not place secrets in this environment because its job only records approval.

The detection workflow enumerates pull request files through the API.
It refuses decisions at GitHub's 3,000-file enumeration cap.
Protected changes wait for environment approval and still require CODEOWNERS review under the default-branch ruleset.
A new head SHA cancels the old run and requires the current change set to pass again.

## SHA-bound evidence

The trusted builder workflow uploads `evidence.json` and invokes the evidence caller with the artifact-producing run ID, source conclusion, and exact pull request head SHA.
The validation workflow requires:

- the full lowercase commit SHA to match the source run;
- a successful source workflow conclusion;
- successful, zero-exit command records;
- SHA-256 output digests for every command;
- an ISO-8601 creation timestamp;
- the pipeline CLI evidence SHA-256 digest.

GitHub artifact transport verifies the uploaded artifact digest.
The workflow imports `VerificationEvidenceSchema` and `evidenceDigest` from the exact pinned CLI package rather than maintaining a second evidence contract.
The evidence envelope additionally binds the declared verification result to the immutable source SHA.
Any new commit invalidates prior evidence and requires a new CI run and artifact.

Evidence proves what the configured producer reported.
It is not an independent human approval and does not grant merge or release authority.

## Required CI and merge queue

Use one stable required CI aggregation job instead of adding every matrix child to branch protection.
The aggregator receives `toJSON(needs)` and accepts only `success`, except for explicitly allowlisted skipped jobs.
Unknown, cancelled, omitted, or failed dependencies fail the aggregate.
On `merge_group`, it also requires a GitHub merge-queue ref and rejects skip allowlists when queue policy is active.

All required pull request workflows must also listen to `merge_group`.
Without that trigger, merge-queue entries cannot produce required checks and will stall.
Do not use path filters on workflows that provide required check names because an omitted workflow can leave a required check pending forever.

GitHub derives check context names from the caller workflow, caller job, and reusable job.
Run the installed workflows once, copy the exact observed check contexts into the ruleset manifest, and then activate enforcement.
Renaming workflows or jobs is a release-boundary change because it can change required check contexts.
Only adapter validation and aggregate CI are branch status requirements in the supplied manifest because they execute against merge-group SHAs.
SHA-bound builder evidence remains a pre-queue CLI gate because a merge group has a different synthetic SHA from the pull request head.
Metadata and human gates run before queue entry and remain CLI-verified shipping prerequisites.

## Base-policy scope and file uncertainty

The base-policy scope workflow runs on `pull_request_target` without executing pull request code.
It rejects GitHub's 3,000-file enumeration boundary, checks out the immutable base SHA, and invokes `agent-pipeline review scope`.
The workflow then confirms that the CLI reported the same base SHA, head SHA, file count, and policy SHA.
It does not reimplement namespace, control-plane, or high-risk path authority.
The CLI review scope intentionally requires trusted build evidence, so the initial run may remain blocked until the builder records evidence and reruns the same head-SHA check.

## Production release boundary

Merge authority and production release authority are separate.
The shipper may enable auto-merge or enqueue an eligible pull request, but it never bypasses branch protection.
Production exposure remains a human decision through a separately protected environment such as `production-release`.
Do not reuse the control-plane approval environment for production credentials.

The CLI does not perform a deployment or expose production traffic.
An external deployment producer must publish a GitHub deployment for the PR's actual `mergeCommitSha`, not its pre-merge head SHA.
This distinction is required for squash and rebase merges.
Configure `deployment.environment`, a nonempty `deployment.trustedActors` list, and nonempty `deployment.healthChecks` in the trusted adapter.
The deployment payload must contain `artifactId` as an immutable `sha256:<64 lowercase hex digits>` digest or `<image>@sha256:<digest>`.

The gate selects the latest deployment of that merged SHA and environment.
Its creator and latest status creator must be configured trusted external actors, the latest status must be `success` for that environment, and every configured health check must have completed successfully on the merged SHA.
A supplied `--deployment-id` must match that latest deployment.
The external producer remains responsible for actually deploying the declared artifact and running meaningful health checks against it; the CLI verifies published GitHub evidence, not the contents of a running server.

```bash
agent-pipeline deploy check --pr 123 --deployment-id 456
agent-pipeline deploy record --pr 123 --deployment-id 456 --dry-run
agent-pipeline release authorize --pr 123 --deployment-id 456 --dry-run
agent-pipeline release check --pr 123 --deployment-id 456
```

Deployment recording requires the configured deployer actor.
Release authorization requires a configured human approver and binds PR, merged SHA, deployment ID, latest status ID, environment, artifact digest, policy SHA, and configuration digest.
`release check` independently re-reads the live deployment and health evidence and requires an exact matching authorization.
New status/deployment identities, changed policy, failed health checks, revocation, and incomplete legacy records cannot silently reuse an older authorization.
Caller-supplied `healthy` strings and free-form evidence lists no longer satisfy this contract.
The protected external production system must consult the authorization gate; a local CLI refusal cannot constrain a different privileged client.

## Failure recovery

| Failure | Recovery |
| --- | --- |
| Adapter validation cannot install the CLI | Verify the exact published version, registry URL, package visibility, and read-only registry token. |
| Adapter contract is invalid | Correct the adapter and rerun on the new head SHA. |
| Control-plane detection reaches 3,000 files | Split the pull request so GitHub can provide a complete file decision. |
| Base-policy scope reaches 3,000 files | Split the pull request; neither the workflow nor an agent may infer missing files. |
| Control-plane job waits | An authorized human reviews the diff and approves or rejects the configured environment. |
| Evidence is missing | Rerun the trusted builder evidence producer for the current SHA and confirm the artifact name and retention policy. |
| Evidence SHA or run ID is stale | Produce new evidence from the current source run; never edit or relabel old evidence. |
| Required CI reports skipped or unknown | Fix the caller's `needs` graph or explicitly allow a policy-approved skip. |
| Merge queue stalls | Confirm every required workflow handles `merge_group` and that the exact check contexts match the ruleset. |
| Installation reports `PARKED_MERGE_QUEUE_UNAVAILABLE` | Keep the repository parked until an administrator enables the queue or approves a policy change. |
| GitHub API is unavailable or returns an unknown shape | Park the lane and retry only as a classified transient failure; do not bypass enforcement. |

## Platform limitations

Environment required reviewers, merge queue, rulesets, and organization-wide required workflows depend on the repository's GitHub plan and organization policy.
When active branch rules cannot be read, installation validation cannot distinguish an unsupported plan from insufficient administration permission and parks a queue-required repository.
Fork pull requests do not receive repository secrets.
Private reusable workflows must be explicitly shared with target repositories through Actions access settings.
GitHub's generated check context names are not known until callers run.
The platform file-list API is capped at 3,000 changed files.
Artifact retention can remove old evidence, so merge eligibility must use current evidence rather than archival assumptions.

## Future GitHub App adapter

A future GitHub App transport should mint short-lived installation tokens and map its permissions to the same adapter operations used by local `gh` and Actions.
The App may improve installation, organization policy, rate-limit attribution, and webhook handling.
It must not change state-machine rules, evidence binding, independent review requirements, merge authority, or release boundaries.
An App identity is still not an independent human approver and must not approve its own protected changes.

<!-- prettier-ignore-end -->

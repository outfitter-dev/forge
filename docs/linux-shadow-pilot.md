# Two-check Linux shadow pilot

This report-only qualification runs `bun run typecheck` and `bun run test` separately on Forge's existing hosted Linux x64 route. Its reviewed declaration is `examples/checks/forge-linux-v2.json`, read from the admitted base. The root `forge.json` and current `forge-check` pipeline retain the authoritative aggregate, including Ropes linting, formatting and type checking. The shadow pair has less coverage and supplies no enforcement-cutover evidence.

## Hosted settings

Generate the two settings-defined jobs with `bun qualification/linux-shadow/pipeline.ts <trusted-runner-sha>`. The argument must be the exact reviewed, published orchestration revision. Use a separate manual-only pipeline on the existing `forge-pr` cluster and `linux-medium` queue, with automatic triggers, workflow tokens and GitHub status publication disabled. Creating or changing that pipeline requires the scoped pilot grant. The existing required pipeline must remain independently configured.

Each build is admitted by an operator with an exact source commit and `FORGE_SHADOW_BASE` commit. The trusted bootstrap skips agent checkout, declares no plugins or dynamic uploads, and fetches its orchestration at the pinned revision. It clones the proposal with hooks disabled, prepares dependencies from the trusted frozen lockfile, and compares that lockfile with the admitted base and source. A changed declaration or dependency pin is nonpassing until separately admitted.

The protected parent owns source, Git metadata, installed dependencies, launcher and receipt storage. Every checkout-tool invocation and product command passes through a fixed launcher that clears the environment, supplementary groups and privilege escalation before execution under a fresh job-specific account. The bootstrap refuses accessible parent credentials, agent sockets and mutable protected paths. Temporary fixtures remain available under `/tmp`. Source and dependency fingerprints are audited before and after execution.

Dependencies are installed from the trusted manifest and lockfile in a separate staging directory, then moved into the proposal's `node_modules` before root custody. Keeping the actual immutable directory inside the checkout preserves Ropes' own dependency-installation guard. Admission permits only that independently named dependency directory among ignored inputs; the normal project runner continues to reject ignored inputs without this explicit host admission. Product commands use ordinary `umask 022` so permission-sensitive tests retain their intended fixtures, while protected parent storage retains `umask 077` and explicit private modes.

The parent records the native Linux architecture, protected Bun process architecture/version, exact plan, check/attempt identity, command completion and hashes of the exact receipt bytes. It uploads the protected `receipt.json`, `capture.json`, `admission.json` and `isolation.json` for its own step. Product-generated files cannot substitute for this capture.

## Independent collection

For each check, collect the actual pipeline, build and job with the authenticated Buildkite MCP `get_pipeline`, `get_build` and `get_job` tools. This adapter accepts the connector's lightweight `get_build` result, which exposes top-level `pipeline_slug` and omits the raw REST API's nested `pipeline` object. Do not substitute a raw REST snapshot without explicitly adapting and verifying that boundary. Bind organization/pipeline/build/job IDs, actual queue UUID, step key, source commit, build source, completion/exit status, soft-failure and retry/supersession state. Compare the actual settings-defined job command with the independently generated approved command and retain its SHA-256 as `launcherDigest`. Normalize the agent's native architecture separately from the protected runtime observation.

Download each receipt and capture from that exact job. Recompute the admitted plan from the trusted base declaration/profile. The collection input has `admission`, the authenticated `pipeline`, `buildBefore`, `buildAfter`, `jobsBefore`, `jobsAfter`, and `artifacts`. Job snapshots must include agent detail and only current attempts. Each artifact entry contains the exact job's listing `metadata` and the local `file` holding downloaded bytes. Collect the second job snapshot after downloading the artifacts.

Run `bun qualification/linux-shadow/collect.ts <authenticated-collection.json> <trusted-runner-sha>`. The adapter verifies pipeline settings and exact approved command, build/commit identity, current unique steps, assigned cluster/queue, provider-native architecture, retry state and stable job completion, then binds the exact artifact bytes to their job. It constructs the FOR-120 attempts and observations mechanically and invokes the receipt verifier and aggregate. A fresh evaluation envelope records every invocation. The local collection file carries authenticated tool observations and does not authenticate its own contents.

Retain the exact source/base, plan identity, both provider job IDs, captures, aggregate, current authoritative CI result, job start/finish times, command durations and installation/collection overhead. Compare equivalent source revisions. Report the shadow pair's missing Ropes coverage and current CI's additional work explicitly.

## Cases and shutdown

Qualify both checks passing, a clean source commit with only a type error, a clean source commit with only a failing test, and a fresh build retry on the same SHA. Each failing case must preserve the other check's real result. Exercise missing and stale evidence against the captured hosted records and require a nonpassing aggregate. A superseded attempt cannot fill the current set.

At the endpoint, stop scheduling manual shadow builds and read back all remaining jobs. Preserve the reviewed evidence in the owning Linear record. Disable or archive the dedicated pipeline only under the corresponding grant. Required-status cutover, queue activation, automatic admission, releases and deployments retain their separate decisions.

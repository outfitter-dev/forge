# Rehearse one dependency on Buildkite

This is a non-publishing exercise for [FOR-78](https://linear.app/outfitter/issue/FOR-78). The upstream pipeline prepares the already published Forge canary Y. A [synchronous trigger](https://buildkite.com/docs/pipelines/configure/step-types/trigger-step) starts a separate pipeline for the private consumer X. Each attempt stops after the [packed candidate check](release-publisher.md#rehearse-with-packed-candidates). The child must read npm for itself even when the parent passed or an earlier attempt succeeded.

Both pipelines use the same trusted Forge runner revision. X gets a temporary local Git repository of its own. This tests artifact transfer and dependency decisions under the existing Buildkite identity. It does not exercise two independent GitHub installations, authenticate an npm producer or grant publication authority.

## Before the first build

- Record the full merged Forge commit and tree, both pipeline slugs and settings, toolchain versions, the two authorization digests and the registry. Use the reviewed [fixture pins](../qualification/release-dependency.ts). Reject drift before running the fixture.
- Use two private, manual-only pipelines in the same unprivileged cluster. Keep webhooks, GitHub status publishing, branch builds, pull requests, tags and automatic retries off. Leave required-check pipelines alone. Use existing permission to build both pipelines. Stop if the [trigger rules](https://buildkite.com/docs/pipelines/configure/step-types/trigger-step#permissions) or artifact scope prevent the handoff.
- Pin steps in settings. Skip automatic checkout. Require the expected organization, pipeline, branch and commit, fetch the reviewed commit without credentials and verify the tree. Run the fixture as an unprivileged user with an empty job-specific directory, a clean environment and the pinned tools. Keep agent access with the outer step. Never pass signing keys, release tokens or agent credentials to the fixture.
- Use [ordered concurrency](https://buildkite.com/docs/pipelines/configure/workflows/controlling-concurrency) with a limit of one per package and channel on the command steps. Use dedicated rehearsal group names. The parent must release its slot before waiting on the trigger.

## One parent and one child

These are settings excerpts. Substitute the approved full revision and the two slugs before validating the settings. Use Bash with `set -euo pipefail`. Escape runtime dollar signs as `$$` in Buildkite YAML. Keep cross-pipeline inputs out of shell source.

1. In `forge-dependency-y`, run the trusted command with role `y` in step `pack-y`. Use the group `forge-rehearsal/outfitter/forge-publish-canary/latest`. Upload only `y.tgz` and `y.json` from its fresh directory with `buildkite-agent artifact upload`. Both uploads must succeed before the trigger can run.
2. Add this step to the parent. The child has its own verdict. A missed callback or a parent build marked green cannot substitute for its receipt.

```yaml
- label: Rehearse X against Y
  key: check-x
  depends_on: pack-y
  trigger: forge-dependency-x
  async: false
  build:
    branch: main
    commit: "<approved full Forge revision>"
```

3. In `forge-dependency-x`, use group `forge-rehearsal/fixture/forge-dependent/latest`. Accept only a trigger from the expected parent. Use the [Buildkite-provided identifiers](https://buildkite.com/docs/pipelines/configure/environment-variables) to select that build's [artifacts](https://buildkite.com/docs/pipelines/configure/artifacts). Keep the download and the fixture invocation in one command step so they share a fresh workspace and the same concurrency slot. These checks scope the rehearsal and complement Buildkite's own permissions. They cannot authorize a release.

```yaml
- label: Fetch Y from its parent build
  key: check-x
  concurrency: 1
  concurrency_group: forge-rehearsal/fixture/forge-dependent/latest
  concurrency_method: ordered
  command: |
    set -euo pipefail
    [[ "$$BUILDKITE_SOURCE" == trigger_job ]] || exit 1
    [[ "$$BUILDKITE_TRIGGERED_FROM_BUILD_PIPELINE_SLUG" == forge-dependency-y ]] || exit 1
    parent="$${BUILDKITE_TRIGGERED_FROM_BUILD_ID:?missing parent build}"
    for file in y.json y.tgz; do
      buildkite-agent artifact download "$$file" . --build "$$parent" --step pack-y
      [[ -f "$$file" && ! -L "$$file" ]] || exit 1
    done
```

4. Give the unprivileged fixture only these two regular files and the trusted runner. Run role `x` and retain its exit status. Upload `edge.json` when present, including on a non-passing decision. A missing receipt, failed upload or nonzero exit prevents success. The successful receipt must say `dryRun: true`, match both pins, report the expected import and record a fresh `satisfied` decision with complete registry evidence. Stop there.

## Exercise recovery

| Drill | Required observation |
| --- | --- |
| Failed Y | Stop the parent before the trigger. No X build starts. Correct the failure before a new attempt. |
| Canceled child | Cancel only the disposable X attempt. Absence of a completed check gives no success. Retry against the same Y build and keep both attempt links. |
| X fails after checking Y | Keep the dependency receipt and the failed job result separately. Repeat only X, with a fresh directory and registry read. No claim was spent here. |
| Duplicate delivery | Trigger X twice from one Y build. Verify serialized command intervals, the same two digests and separate fresh reads. |
| Missing notification or restart | Use the preserved Y inputs without any callback payload. Refuse altered bytes or authorization. A previous green receipt cannot satisfy a new attempt. |

Record the parent and child build URLs, job IDs, attempt times, source revision, tarball integrities, digests, decision and disposition per attempt. Keep the receipts separately from Buildkite's retention window. Distinguish a deliberate drill from a service failure. A real X failure after a claim would require reconciliation and a new X authorization before another attempt. Keep live publication and changes to access separate.

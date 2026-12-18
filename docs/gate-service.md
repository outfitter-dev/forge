# Gate service

The Forge Worker posts the required `Forge gate` check across allowlisted Outfitter repositories configured in `FORGE_REPOSITORIES`. Buildkite runs each repository's project checks, and the Outfitter Forge App judges their result with the PR's draft, hold, review-thread and review-decision state. The active [Forge main ruleset](https://github.com/outfitter-dev/forge/rules/28955745) and matching rulesets on allowlisted repositories pin the check to App `6101844`. [FOR-39](https://linear.app/outfitter/issue/FOR-39) records initial activation on Forge.

## How a result is reported

1. Buildkite posts the repository's configured `buildkite/<pipeline>` commit status (from `FORGE_REPOSITORIES`, or `BUILDKITE_STATUS_CONTEXT` in single-repository fallback mode) on the pull request's commit as `buildkite[bot]`. GitHub sends the Forge App a signed `status` event to `/webhooks/github`. The payload is used only to name the repository and commit, and finished states (`success`, `failure`, `error`) and `pending` wake an evaluation.
2. The Worker resolves the target repository against `FORGE_REPOSITORIES` and mints a one-hour installation token narrowed exclusively to that single repository with checks write and pull request, contents, metadata, and status read, then reads the commit's statuses and the pull requests that contain it.
3. [`judgeStatuses`](../src/gate-service/status.ts) takes the newest status in the gate context whose author is `buildkite[bot]` (user ID `157537426`). Statuses from any other author never count, even with the same context. A rebuild posts a newer status, so its result replaces the earlier one. GitHub can deliver the `status` event before its API lists that status, so when a finished-status event finds the newest trusted status still pending, or finds none, the Worker reads again after 1, 2 and 4 seconds and logs the extra reads as `lagRetries`. If the last read still reports a trusted pending build, the gate reports a blocking pending verdict. If no trusted status is readable, it posts nothing. Re-evaluate or the next pull request event decides it again. Pull request events and Re-evaluate do not wait.
4. For an ordinary pull request, the commit must be the head of an open pull request from a branch in that configured repository itself. An older commit or a fork's pull request gets no check.
5. [`decide`](../src/gate-service/verdict.ts) and [`readGateCommit`](../src/gate-service/gate-reading.ts) fail the gate when the build failed, errored or was canceled, when the pull request is a draft, when it carries the hold label (`FORGE_HOLD_LABEL`, `forge:hold` as in `forge-gate.json`, matched ignoring ASCII case as GitHub does), or when GraphQL reports any unresolved review thread or `CHANGES_REQUESTED` review decision on the PR head. Thread pagination is read completely (bounded at ten pages) and validates `reviewDecision` against GitHub's allowed enum values. If the review read fails or returns malformed/incomplete data while other checks pass, the gate publishes a blocking pending check (`review-unavailable`) so any prior green check is revoked immediately while the coordinator retries; a head or open-state drift throws so the coordinator re-evaluates cleanly. A check run belongs to the commit, so when several open pull requests share the head, any one of them that is a draft, on hold or has unresolved review findings fails the gate. The title names every reason.
6. It posts the check run on that commit, with a link to the Buildkite build, the time since Buildkite posted its status, and a Re-evaluate button. Re-evaluate and GitHub's re-run arrive at `/webhooks/github` and read the same commit's statuses again. Marking a pull request draft or ready, adding or removing a label, submitting/editing/dismissing a review (`pull_request_review`), creating or deleting an inline review comment (`pull_request_review_comment`, which requires enabling that event on the live Outfitter Forge App `6101844`), and resolving or unresolving a thread (`pull_request_review_thread`) re-decide its current head the same way. A new push gets no check until Buildkite posts the new commit's status. After posting, the gate reads the commit once more and posts again if the verdict changed, so an evaluation that read the pull request just before a hold or review corrects its own stale pass. This narrows the race rather than serializing evaluations; a failed second read is logged as `recheckError`, and Re-evaluate reads the commit again.

The gate holds no Buildkite credentials. It trusts the status because of who posted it: only Buildkite's App can post as `buildkite[bot]`, and GitHub records the author. The pipeline must keep custom statuses off the `buildkite/` prefix and run no `pipeline upload`, so no uploaded step can post its own `buildkite/<pipeline>` status. The check step runs the pull request's own code, so a pull request can make that step pass honestly; the gate reports the result, and review judges the code.

## Merge queue candidate preparation

The service can also evaluate a generated merge-queue commit when the existing trusted Buildkite status event names that exact SHA. It reads GitHub's live `main` queue entries through GraphQL and the effective active branch rules through the Metadata-readable REST endpoint. The rules establish queue build concurrency and maximum entries per merge, both one for this rollout. The two queue views must agree. Complete rules without a queue, together with a null GraphQL queue, allow ordinary PR evaluation. Enabled-queue entry access still needs live qualification with the scoped App token. [FOR-113](https://linear.app/outfitter/issue/FOR-113) tracks that repair.

The gate accepts one entrant at position one. Additional waiting entrants hold this first rollout. An explicit null generated head represents a waiting entry and still counts against the entrant limit. It permits unrelated ordinary PR evaluation, but cannot prove a stored candidate is absent. Stored candidates remain revoked with durable retry until their generated identity is readable. The entry's head must match the build SHA and its base must match the current `main` commit. Its same-repository pull request must target that base, have passing current Buildkite checks, be ready for review, carry no hold, and have no unresolved review threads or requested changes. Incomplete pagination, malformed data and mismatched identity cannot pass. Observing unreadable queue evidence or unsupported limits also retains revocation work for any previously passing candidate.

The Worker records a structured `gate.candidate-read` event on each complete queue read for a listed or previously recorded candidate. Match its repository and generated SHA to the check run. The event includes the observed `main`, effective singleton policy and the member PR numbers with source heads, entry bases and generated SHAs. A null generated SHA denotes a waiting entrant. Only validated revisions and numbers are included. A null `failedChecks` means the stored candidate is absent from this snapshot. An empty list means the entry predicates passed. Verification, review and landing checks remain separate. The queue entry's base must equal `main`. The pull request's own recorded base does not count: in a repository that does not require up-to-date branches it can trail `main`, and GitHub builds the candidate from the entry base anyway.

A failed candidate check run names the predicates that failed at the time of that decision. For example, `entry-count` records multiple entrants, `queue-policy` records unsupported limits, and `entry-base` or `pull-base` records disagreement with the observed `main`. A later `removed-unmerged` report describes a subsequent read and cannot explain the original removal. Use the first failed check and its corresponding observation. No additional GitHub requests or admission changes are needed. These diagnostics require a Worker deployment before they appear on hosted checks.

PR draft, hold and review events, and status updates on its source head, refresh that PR's queued candidate. A pending build leaves the check in progress. A later hold or rebuild asks that repository's `<owner>/<repo>:main` Durable Object to refresh the generated commit as well as its source. The object persists the candidate's identity before publishing a pass. It can replace an earlier green check using that stored identity even when the live queue lookup fails. Pending invalidations survive restart and an alarm retries failed work. If GitHub cannot accept check writes, the last published check remains visible until an update succeeds.

The queue rollout, evidence required for the first landing, and recovery procedure are in [Forge main queue rollout](merge-queue-rollout.md). [FOR-71](https://linear.app/outfitter/issue/FOR-71) tracks production qualification.

## Terminal candidate reconciliation

A queue entry disappearing does not prove a merge. The coordinator records a candidate pass only after its check write succeeds. Before any listed candidate can pass, Forge also reads the exact repository-scoped PR. A previously published pass can finish as terminal success only when that PR is closed and merged at the exact candidate SHA, its stored PR/head identity still matches, and current trusted generated/source build evidence passed no later than GitHub's merge timestamp. Local acknowledgment time is not compared with GitHub's whole-second timestamp. A live candidate hold or other adverse verdict clears its historical pass eligibility.

Confirmed terminal work and candidate mappings are removed. Duplicate events publish nothing for a closed PR, and a stale reappearing queue listing is checked against the exact PR before it can publish again. An already-merged candidate without stored publication proof is skipped rather than given a new green check. Older durable records without that proof cannot be promoted to terminal success.

An open unmerged PR removed while main remains at its original base fails and cleans up. If main instead names the exact candidate while PR merge state lags, up to three pending confirmation publications retain alarm retries before fail-closed cleanup. Later API convergence after that limit requires fresh qualification; the service does not infer a merge. Read or write failures retain the existing durable retry path. Exact merged PR proof remains valid after main advances again. [FOR-117](https://linear.app/outfitter/issue/FOR-117) tracks live requalification separately from this implementation.

## Setup

Each step below needs an owner's sign-in. Do them in this order, because the Worker must exist before secrets can be set on it.

1. **Cluster and pipeline.** Create a cluster with one hosted `linux-medium` queue and no trusted queues or secrets, and a new pipeline in it connected to `outfitter-dev/forge`. It builds pull requests only, with fork builds off and GitHub status publishing on. The existing `forge` pipeline and its trusted lanes stay untouched as the fallback until this slice passes. Define exactly one settings step, with no plugins and no `pipeline upload` after it (hosted agents cannot verify signed steps, so only settings-defined steps are trusted):

   ```yaml
   steps:
     - key: forge-check
       label: forge check
       agents:
         queue: linux-medium
       command: |
         set -euo pipefail
         export BUN_INSTALL=/opt/bun
         curl -fsSL https://bun.sh/install | bash -s "bun-v$(cat .bun-version)"
         curl -fsSL https://mise.run | MISE_INSTALL_PATH=/usr/local/bin/mise MISE_VERSION=v2026.11.10 sh
         id forge >/dev/null 2>&1 || useradd --create-home --shell /bin/bash forge
         chown -R forge:forge .
         runuser -u forge -- env HOME=/home/forge PATH="/opt/bun/bin:/usr/local/bin:/usr/bin:/bin" MISE_DATA_DIR=/home/forge/.local/share/mise MISE_CACHE_DIR=/home/forge/.cache/mise MISE_STATE_DIR=/home/forge/.local/state/mise MISE_CONFIG_DIR=/home/forge/.config/mise TMPDIR=/tmp bash -euo pipefail -c 'mise trust --yes && mise install --locked && bun install --frozen-lockfile && mise exec -- bun run forge check && bun test tests/cli.test.ts'
   ```

   Hosted agents run jobs as root, and Forge's project-check tests refuse root, so the step installs Bun to a shared path and runs the check as an unprivileged `forge` user, as GitHub Actions does. mise installs the rumdl and Lychee versions locked in `mise.lock` (URLs and checksums), which the check needs for Markdown ([FOR-99](https://linear.app/outfitter/issue/FOR-99)). Buildkite interpolates `$VAR` and `${VAR}` in pipeline settings before the job runs, so keep run-time variables out of the step or escape them as `$$VAR`.

   The pipeline is `forge-check` (`01a24d62-94ab-4322-9b4c-73ac54809449`) in cluster `forge-pr`. Its status context, `buildkite/forge-check`, is `BUILDKITE_STATUS_CONTEXT` in [`cloudflare.config.ts`](../cloudflare.config.ts). Keep commit status publishing on, with one status per build, and keep "prevent custom statuses from using the buildkite prefix" on.

   Add a repository webhook on `outfitter-dev/forge` pointing at the pipeline's Buildkite webhook URL, sending **Pull requests** and **Pushes**. Buildkite builds a pull request from its `opened` delivery, but later commits on a same-repo pull request build from the `push` event; `synchronize` alone creates no build ([Buildkite docs](https://buildkite.com/docs/pipelines/source-control/github)). Keep **Build branches** off so pushes only build branches with an open pull request.

2. **Deploy.** From a clean checkout of `main`, run `bun install --frozen-lockfile`, then `bunx cf deploy --tag "$(git rev-parse HEAD)"`. `cf` builds the Worker with Vite through [`vite.config.ts`](../vite.config.ts). No Buildkite token or webhook is needed.
3. **Create the App.** From a forge checkout signed in to `cf`, run `bun scripts/gate-app-convert.ts`. It prints a loopback address; open it as an org owner and click Create on GitHub. GitHub returns the one-time code to that loopback address, never to the Worker, so the code stays out of Cloudflare logs. The script exchanges the code and pipes the private key, client ID and webhook secret to `cf` on stdin (never as arguments). The key lands in a non-extractable `secret_key` binding. Nothing is written to disk.
4. **Install** the App on `outfitter-dev/forge` and the allowlisted `FORGE_REPOSITORIES` repositories (or confirm org installation scope; each evaluation still mints an installation token narrowed to the single target repository).

The App created this way is [Outfitter Forge](https://github.com/apps/outfitter-forge) (App ID 6101844), which posts as `outfitter-forge[bot]`. It was created as `forge-gate` and renamed on 2026-12-07; the App ID, key and installation did not change. The Worker was first deployed from `e4554b4` on 2026-12-07.

## Multi-repository routing

`FORGE_REPOSITORIES` in [`cloudflare.config.ts`](../cloudflare.config.ts) is an explicit JSON map from org-owned `owner/repo` names to their Buildkite commit status contexts (`buildkite/<pipeline-slug>`). Webhooks for any repository outside a valid map return HTTP `202` `{ ignored: true, reason: "repository-not-configured" }` without minting a token or touching coordinator state. A malformed `FORGE_REPOSITORIES` binding fails closed across all repositories: webhook deliveries log a structured `gate.repositories-misconfigured` error and return HTTP `503` `{ error, reason: "repositories-misconfigured" }` instead of silently returning `202`, and `GateCoordinator.recover()` / `drain()` retain any existing pending alarms while making zero GitHub API calls so a transient bad deploy configuration does not discard queued candidate invalidations.

Each configured repository receives its own isolated `ForgeGateCoordinator` Durable Object (`<owner>/<repo>:main`), persists its repository binding in durable state for alarm recovery, refuses cross-repository dispatches, and mints installation tokens narrowed exclusively to that single repository. When a previously configured repository is cleanly removed from a valid `FORGE_REPOSITORIES` map, its coordinator honors explicit disablement by refusing new `receive()` calls, logging `gate.coordinator-disabled`, clearing its alarm in `recover()` / `drain()`, and making zero GitHub API calls until re-enabled.

## Latency

Each evaluation logs `gate.evaluated` with `latencyMs`, the time from Buildkite posting its final status to the check run being posted. The budget is 10 seconds at p95, with a target of about 5 seconds. Read it from Workers observability.

## Retire the entire gate service

For a queue rollback, use the [queue recovery procedure](merge-queue-rollout.md#roll-back). Full retirement requires separate authorization and a replacement for the required check on `main`.

- Uninstall and delete the Outfitter Forge App in the org settings. That revokes its key.
- Delete the `forge` Worker and its route with `cf`.
- Delete the repo webhook on `outfitter-dev/forge` that points at the `forge-check` pipeline (hook 721587547, pull request and push events), then the `forge-check` pipeline and the `forge-pr` cluster (`73ca74b3-93ae-472b-913d-d5799ea8b268`). The older `forge` pipeline is separate and untouched.
- Until a ruleset requires the check, nothing else depends on the Worker. Once [FOR-39](https://linear.app/outfitter/issue/FOR-39) requires it, disable that ruleset first, or no pull request can merge.

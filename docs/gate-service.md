# Gate service

The gate service is the Cloudflare Worker that posts the "Forge gate" check run on forge pull requests. It is slice one of [Design: Forge as a GitHub App](https://linear.app/outfitter/document/design-forge-as-a-github-app-buildkite-runs-forge-judges-e0064d0a1dd2), tracked in [FOR-73](https://linear.app/outfitter/issue/FOR-73). The check's conclusion is the gate's verdict. It is `success` only when Buildkite's check passed, the pull request is ready for review, and it does not carry the `forge:hold` label; anything else is `failure`. Until [FOR-39](https://linear.app/outfitter/issue/FOR-39) requires the check on `main`, a failure is visible but blocks nothing.

## How a result is reported

1. Buildkite posts the `buildkite/forge-check` commit status on the pull request's commit as `buildkite[bot]`. GitHub sends the Forge App a signed `status` event to `/webhooks/github`. The payload is used only to name the commit, and finished states (`success`, `failure`, `error`) and `pending` wake an evaluation.
2. The Worker mints a one-hour installation token narrowed to forge with checks write and pull request and status read, then reads the commit's statuses and the pull requests that contain it.
3. [`judgeStatuses`](../src/gate-service/status.ts) takes the newest status in the gate context whose author is `buildkite[bot]` (user ID `157537426`). Statuses from any other author never count, even with the same context. A rebuild posts a newer status, so its result replaces the earlier one. GitHub can deliver the `status` event before its API lists that status, so when a finished-status event finds the newest trusted status still pending, or finds none, the Worker reads again after 1, 2 and 4 seconds and logs the extra reads as `lagRetries`. If the last read still reports a trusted pending build, the gate reports a blocking pending verdict. If no trusted status is readable, it posts nothing. Re-evaluate or the next pull request event decides it again. Pull request events and Re-evaluate do not wait.
4. The commit must be the head of an open pull request from a branch in forge itself. An older commit or a fork's pull request gets no check.
5. [`decide`](../src/gate-service/verdict.ts) fails the gate when the build failed, errored or was canceled, when the pull request is a draft, or when it carries the hold label (`FORGE_HOLD_LABEL`, `forge:hold` as in `forge-gate.json`, matched ignoring ASCII case as GitHub does). A check run belongs to the commit, so when several open pull requests share the head, any one of them that is a draft or on hold fails the gate. The title names every reason.
6. It posts the check run on that commit, with a link to the Buildkite build, the time since Buildkite posted its status, and a Re-evaluate button. Re-evaluate and GitHub's re-run arrive at `/webhooks/github` and read the same commit's statuses again. Marking a pull request draft or ready, and adding or removing a label, re-decide its current head the same way. A new push gets no check until Buildkite posts the new commit's status. After posting, the gate reads the commit once more and posts again if the verdict changed, so an evaluation that read the pull request just before a hold corrects its own stale pass. This narrows the race rather than serializing evaluations; a failed second read is logged as `recheckError`, and Re-evaluate reads the commit again.

The gate holds no Buildkite credentials. It trusts the status because of who posted it: only Buildkite's App can post as `buildkite[bot]`, and GitHub records the author. The pipeline must keep custom statuses off the `buildkite/` prefix and run no `pipeline upload`, so no uploaded step can post its own `buildkite/forge-check` status. The check step runs the pull request's own code, so a pull request can make that step pass honestly; the gate reports the result, and review judges the code.

## Merge queue candidate preparation

The service can also evaluate a generated merge-queue commit when the existing trusted Buildkite status event names that exact SHA. It reads GitHub's live `main` queue through GraphQL and accepts one entrant at position one, with queue build concurrency and maximum entries per merge both set to one. Additional waiting entrants hold this first rollout. The entry's head must match the build SHA and its base must match the current `main` commit. Its same-repository pull request must target that base, have passing current Buildkite checks, be ready for review, carry no hold, and have no unresolved review threads or requested changes. Incomplete pagination, malformed data and mismatched identity cannot pass.

PR draft, hold and review events, and status updates on its source head, refresh that PR's queued candidate. A readable pending rebuild blocks both the source PR and its generated candidate, replacing any previous pass. A candidate that disappears or becomes unreadable during the read after posting is corrected to failure. Ordinary PR evaluation completes independently when the queue refresh cannot read GitHub. Candidate refresh failures are logged as `gate.queue-refresh-failed`.

This code prepares [FOR-71](https://linear.app/outfitter/issue/FOR-71). Live qualification must establish that GitHub's `MergeQueueEntry.headCommit` names the generated merge-group SHA and that the repository-scoped App token can read the queue. The token requests the App's existing contents read permission. A new App permission, Worker deployment, Buildkite settings change or production ruleset change requires the approved rollout. Buildkite's merge-queue builds and its GitHub webhook's Merge groups event must be enabled before requiring the queue. See [Buildkite's merge queue guide](https://buildkite.com/docs/pipelines/tutorials/github-merge-queue).

The service uses GitHub's live queue as its candidate registry. A later PR event whose queue lookup fails cannot recover the candidate SHA to invalidate a previously posted pass. Read-after-write correction narrows concurrent event races without serializing them. Late holds, unavailable refreshes, destroyed candidates and base changes need live qualification and a stronger invalidation mechanism before unattended admission under [FOR-75](https://linear.app/outfitter/issue/FOR-75).

The rollout begins with a separately approved infrastructure PR under the existing rules, after fresh checks and independent review. Deploy its Worker from clean `main` only after the deployment go-ahead, verify ordinary PR behavior and the App's queue read, enable the Buildkite merge-queue build and webhook settings, then activate the squash queue ruleset. The FOR-40 lower qualification PR is the first queued trial and waits for its generated commit's checks and confirmed GitHub landing. Failure to refresh an earlier candidate pass remains an open rollout risk requiring disposition before enabling unattended admission.

Before activation, save the live ruleset payload and Worker version. Rollback restores the prior ruleset, redeploys the previous Worker version, and restores the Buildkite/webhook settings if the trial changed them. Restoring the prior ruleset removes the queue requirement while retaining its existing App-pinned Forge gate and PR protections. Each production change follows its explicit approval.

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
         id forge >/dev/null 2>&1 || useradd --create-home --shell /bin/bash forge
         chown -R forge:forge .
         runuser -u forge -- env HOME=/home/forge PATH="/opt/bun/bin:/usr/local/bin:/usr/bin:/bin" bash -euo pipefail -c 'bun install --frozen-lockfile && bun run forge check && bun test tests/cli.test.ts'
   ```

   Hosted agents run jobs as root, and Forge's project-check tests refuse root, so the step installs Bun to a shared path and runs the check as an unprivileged `forge` user, as GitHub Actions does. Buildkite interpolates `$VAR` and `${VAR}` in pipeline settings before the job runs, so keep run-time variables out of the step or escape them as `$$VAR`.

   The pipeline is `forge-check` (`01a24d62-94ab-4322-9b4c-73ac54809449`) in cluster `forge-pr`. Its status context, `buildkite/forge-check`, is `BUILDKITE_STATUS_CONTEXT` in [`cloudflare.config.ts`](../cloudflare.config.ts). Keep commit status publishing on, with one status per build, and keep "prevent custom statuses from using the buildkite prefix" on.

   Add a repository webhook on `outfitter-dev/forge` pointing at the pipeline's Buildkite webhook URL, sending **Pull requests** and **Pushes**. Buildkite builds a pull request from its `opened` delivery, but later commits on a same-repo pull request build from the `push` event; `synchronize` alone creates no build ([Buildkite docs](https://buildkite.com/docs/pipelines/source-control/github)). Keep **Build branches** off so pushes only build branches with an open pull request.

2. **Deploy.** From a clean checkout of `main`, run `bun install --frozen-lockfile`, then `bunx cf deploy --tag "$(git rev-parse HEAD)"`. `cf` builds the Worker with Vite through [`vite.config.ts`](../vite.config.ts). No Buildkite token or webhook is needed.
3. **Create the App.** From a forge checkout signed in to `cf`, run `bun scripts/gate-app-convert.ts`. It prints a loopback address; open it as an org owner and click Create on GitHub. GitHub returns the one-time code to that loopback address, never to the Worker, so the code stays out of Cloudflare logs. The script exchanges the code and pipes the private key, client ID and webhook secret to `cf` on stdin (never as arguments). The key lands in a non-extractable `secret_key` binding. Nothing is written to disk.
4. **Install** the App on `outfitter-dev/forge` only.

The App created this way is [Outfitter Forge](https://github.com/apps/outfitter-forge) (App ID 6101844), which posts as `outfitter-forge[bot]`. It was created as `forge-gate` and renamed on 2026-12-07; the App ID, key and installation did not change. The Worker was first deployed from `e4554b4` on 2026-12-07. Narrow an installation that covers more repositories under the org's installed GitHub Apps settings; the Worker only mints tokens for `outfitter-dev/forge`, so a wider installation changes no gate result.

## Latency

Each evaluation logs `gate.evaluated` with `latencyMs`, the time from Buildkite posting its final status to the check run being posted. The budget is 10 seconds at p95, with a target of about 5 seconds. Read it from Workers observability.

## Rollback

- Uninstall and delete the Outfitter Forge App in the org settings. That revokes its key.
- Delete the `forge` Worker and its route with `cf`.
- Delete the repo webhook on `outfitter-dev/forge` that points at the `forge-check` pipeline (hook 721587547, pull request and push events), then the `forge-check` pipeline and the `forge-pr` cluster (`73ca74b3-93ae-472b-913d-d5799ea8b268`). The older `forge` pipeline is separate and untouched.
- Until a ruleset requires the check, nothing else depends on the Worker. Once [FOR-39](https://linear.app/outfitter/issue/FOR-39) requires it, disable that ruleset first, or no pull request can merge.

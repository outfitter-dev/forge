# Gate service

The gate service is the Cloudflare Worker that posts the "Forge gate" check run on forge pull requests. It is slice one of [Design: Forge as a GitHub App](https://linear.app/outfitter/document/design-forge-as-a-github-app-buildkite-runs-forge-judges-e0064d0a1dd2), tracked in [FOR-73](https://linear.app/outfitter/issue/FOR-73). The check is report-only: its conclusion is always `neutral` and the title carries the result.

## How a result is reported

1. Buildkite sends a signed `job.finished` or `build.finished` webhook to `/webhooks/buildkite`. The signature is checked, and the payload is used only to name the build.
2. The Worker reads that build over the Buildkite REST API with a read-only token.
3. [`judgeBuild`](../src/gate-service/buildkite-build.ts) accepts the result only when the build belongs to the configured pipeline UUID and slug, came from the GitHub webhook (`source: webhook`) for a pull request in `outfitter-dev/forge`, and has exactly one current script job with the step key defined in pipeline settings. Retried jobs are superseded by their retry. Two current jobs with the key are never trusted.
4. The Worker mints a one-hour installation token narrowed to forge with checks write and pull request read, and confirms the build commit is still the open pull request's head. A build for an older commit is dropped.
5. It posts the check run on the head commit, with a link to the job, the time since the step finished, and a Re-evaluate button. Re-evaluate and GitHub's re-run arrive at `/webhooks/github` and read the same build again.

Commit statuses are never trusted on their own, because steps uploaded by pull request code can post them through Buildkite's App.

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

   Put the new pipeline's UUID and slug in `BUILDKITE_PIPELINE_ID` and `BUILDKITE_PIPELINE_SLUG` in [`cloudflare.config.ts`](../cloudflare.config.ts) (set to `forge-check`, `01a24d62-94ab-4322-9b4c-73ac54809449`, in cluster `forge-pr`).

   Add a repository webhook on `outfitter-dev/forge` pointing at the pipeline's Buildkite webhook URL, sending **Pull requests** and **Pushes**. Buildkite builds a pull request from its `opened` delivery, but later commits on a same-repo pull request build from the `push` event; `synchronize` alone creates no build ([Buildkite docs](https://buildkite.com/docs/pipelines/source-control/github)). Keep **Build branches** off so pushes only build branches with an open pull request.
2. **Deploy.** From a clean checkout of `main`, run `bunx cf deploy --tag "$(git rev-parse HEAD)"`, then set `BUILDKITE_API_TOKEN` (a token with `read_builds` on the outfitter organization only) and `BUILDKITE_WEBHOOK_SECRET` with `bunx cf workers secrets update`.
3. **Buildkite webhook.** Under **Settings → Notification Services**, add a Webhook pointing at `https://forge.outfitter.dev/webhooks/buildkite`, in signature mode (`X-Buildkite-Signature`) with the same secret, subscribed to `job.finished`, `build.finished` and `ping` for the new pipeline.
4. **Create the App.** From a forge checkout signed in to `cf`, run `bun scripts/gate-app-convert.ts`. It prints a loopback address; open it as an org owner and click Create on GitHub. GitHub returns the one-time code to that loopback address, never to the Worker, so the code stays out of Cloudflare logs. The script exchanges the code and pipes the private key, client ID and webhook secret to `cf` on stdin (never as arguments). The key lands in a non-extractable `secret_key` binding. Nothing is written to disk.
5. **Install** the App on `outfitter-dev/forge` only.

## Latency

Each evaluation logs `gate.evaluated` with `latencyMs`, the time from the step finishing in Buildkite to the check run being posted. The budget is 10 seconds at p95, with a target of about 5 seconds. Read it from Workers observability.

## Rollback

- Uninstall and delete the Forge gate App in the org settings. That revokes its key.
- Delete the Buildkite notification service and revoke the read token.
- Delete the `forge` Worker and its route with `cf`.
- Delete the repo webhook on `outfitter-dev/forge` that points at the `forge-check` pipeline (hook 721587547, pull request and push events), then the `forge-check` pipeline and the `forge-pr` cluster (`73ca74b3-93ae-472b-913d-d5799ea8b268`). The older `forge` pipeline is separate and untouched.
- Nothing else depends on the Worker while the check is report-only.

The gate does not need Buildkite's own commit statuses, so `forge-check` needs no personal GitHub authorization in Buildkite. Those statuses are the path pull request code can spoof, which is why the gate reads the build record instead.

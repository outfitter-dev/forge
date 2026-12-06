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

1. **Pipeline settings.** In a cluster with no trusted queues, define the check step in the pipeline settings with `key: forge-check`, ahead of any `pipeline upload`. Turn on GitHub status publishing. Put the pipeline UUID in `BUILDKITE_PIPELINE_ID` in [`cloudflare.config.ts`](../cloudflare.config.ts); until then no build matches and nothing is posted.
2. **Deploy.** From a clean checkout of `main`, run `bunx cf deploy --tag "$(git rev-parse HEAD)"`, then set `BUILDKITE_API_TOKEN` (a token with `read_builds` on the outfitter organization only) and `BUILDKITE_WEBHOOK_SECRET` with `bunx cf workers secrets update`.
3. **Buildkite webhook.** Under **Settings → Notification Services**, add a Webhook pointing at `https://forge.outfitter.dev/webhooks/buildkite`, in signature mode (`X-Buildkite-Signature`) with the same secret, subscribed to `job.finished`, `build.finished` and `ping` for the forge pipeline.
4. **Create the App.** From a forge checkout signed in to `cf`, run `bun scripts/gate-app-convert.ts`. It prints a loopback address; open it as an org owner and click Create on GitHub. GitHub returns the one-time code to that loopback address, never to the Worker, so the code stays out of Cloudflare logs. The script exchanges the code and pipes the private key, client ID and webhook secret to `cf` on stdin (never as arguments). The key lands in a non-extractable `secret_key` binding. Nothing is written to disk.
5. **Install** the App on `outfitter-dev/forge` only.

## Latency

Each evaluation logs `gate.evaluated` with `latencyMs`, the time from the step finishing in Buildkite to the check run being posted. The budget is 10 seconds at p95, with a target of about 5 seconds. Read it from Workers observability.

## Rollback

- Uninstall and delete the Forge gate App in the org settings. That revokes its key.
- Delete the Buildkite notification service and revoke the read token.
- Delete the `forge` Worker and its route with `cf`.
- Nothing else depends on the Worker while the check is report-only.

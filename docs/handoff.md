# Forge implementation handoff

Current milestone: Forge gates its own repository. Buildkite runs the checks, the Forge gate Worker judges them, and a ruleset on `main` requires the Forge gate check. The plan and its order live on [Forge: Operational foundation](https://linear.app/outfitter/project/forge-operational-foundation-c92297778c5b).

## What runs today

- **Buildkite `forge-check`** ([pipeline](https://buildkite.com/outfitter/forge-check)) builds every same-repository pull request on hosted Linux agents in the PR-only `forge-pr` cluster. Its single settings-defined step runs `bun run forge check` and the evaluator CLI tests, as an unprivileged user. It replaced the Actions `check` job ([FOR-76](https://linear.app/outfitter/issue/FOR-76)). See [Forge check](forge-check.md).
- **Forge gate Worker** at `forge.outfitter.dev` ([gate service](gate-service.md)) reads Buildkite's `buildkite/forge-check` commit status, accepted only from `buildkite[bot]`, and posts the **Forge gate** check run as the Outfitter Forge GitHub App. The check passes only when the build passed, the pull request is ready for review and no pull request on the commit carries `forge:hold`. It holds no Buildkite credentials.
- **GitHub Actions** runs CodeQL, the advisory Ropes Markdown job and, for fork pull requests only, the project check that Buildkite does not build. `npm-publish.yml` stays on Actions because npm trusted publishing accepts only GitHub's identity.

Fresh checkouts use `./scripts/bootstrap.sh` with the exact Bun pin in `.bun-version`. The repository is public under MIT; the package remains unpublished with `private: true`. [Standing delivery authority](../AGENTS.md#standing-delivery-authority) and [owned failure recovery](../AGENTS.md#owned-failure-recovery) govern scoped delivery.

## Next work

| Work | State and next action |
| --- | --- |
| [FOR-39 required gate](https://linear.app/outfitter/issue/FOR-39) | Ruleset payload and runbook ready in [required-gate-rollout.md](required-gate-rollout.md). Activation needs Matt's approval, then the five qualification cases. |
| [FOR-76 retire the Actions check](https://linear.app/outfitter/issue/FOR-76) | Done: the Actions `check` job is removed; see [Actions coverage inventory](actions-coverage-inventory.md#retirement). CodeQL, Ropes Markdown and `npm-publish.yml` stay. |
| [FOR-40 live acceptance](https://linear.app/outfitter/issue/FOR-40) | Qualify the gate and consumer workflow on real pull requests once enforcement is on. |
| Full evaluator in the Worker | The policy in [`forge-gate.json`](../forge-gate.json) (agent review, unresolved findings) and the [Forge gate evaluator](forge-gate.md) are built but not run live. Moving them into the Worker needs a per-pull-request ledger (Durable Object), which also serializes evaluations of one commit. |
| Narrow the App | The Outfitter Forge App is installed org-wide with read access to contents and pull requests. Narrow the install, or confirm it, before requiring the gate on any other repository. |

## Retired

The self-hosted trusted lane (the old [Forge pipeline](https://buildkite.com/outfitter/forge), `forge-trusted` and `forge-project` queues, Beam and UTM workers, and the Buildkite OIDC to Google federation) was retired on 2026-12-07 after the gate moved to the status path ([FOR-73](https://linear.app/outfitter/issue/FOR-73)). Records of that work remain in [buildkite-pipeline.md](buildkite-pipeline.md), [buildkite-lanes-plan.md](buildkite-lanes-plan.md) and the Beam qualification project; treat their live-host and credential details as historical.

## Pilot evidence and recovery records

Use the README's [documentation index](../README.md#start-here) for current references and dated qualification records. [Pilot qualification](pilot-qualification.md), [session closeout](session-closeout.md), and the hosted-review qualification records preserve their original subjects and limits. Per-increment history is retained in Git, merged PRs and the owning Linear issues. [Legacy Forge retirement](legacy-forge.md) records the archived predecessor.

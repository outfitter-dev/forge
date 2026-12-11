# Forge implementation handoff

Current milestone: Forge gates its own repository on a required native squash merge queue, enforces resolved review threads, and ships qualified unattended npm publishing and stack-prefix admission controllers. Buildkite runs the checks, the Forge gate Worker judges them, and a ruleset on `main` requires the Forge gate check with `bypass_actors: []`. The plan and its order live on [Forge: Operational foundation](https://linear.app/outfitter/project/forge-operational-foundation-c92297778c5b).

## What runs today

- **Buildkite `forge-check`** ([pipeline](https://buildkite.com/outfitter/forge-check)) builds every same-repository pull request on hosted Linux agents in the PR-only `forge-pr` cluster. Its single settings-defined step runs `bun run forge check` and the evaluator CLI tests, as an unprivileged user. It replaced the Actions `check` job ([FOR-76](https://linear.app/outfitter/issue/FOR-76)). See [Forge check](forge-check.md).
- **Forge gate Worker** at `forge.outfitter.dev` ([gate service](gate-service.md)) reads Buildkite's `buildkite/forge-check` commit status, accepted only from `buildkite[bot]`, and posts the **Forge gate** check run as the Outfitter Forge GitHub App. The check passes only when the build passed, the pull request is ready for review, no pull request on the commit carries `forge:hold`, and all ordinary pull request review threads are resolved ([FOR-127](https://linear.app/outfitter/issue/FOR-127), with `pull_request_review_comment` webhooks revoking green checks immediately when a new inline thread opens). It holds no Buildkite credentials.
- **Native squash merge queue & stack-prefix admission** ([admission rehearsal & controller](admission-rehearsal.md)): `main` runs a singleton squash merge queue (`Outfitter Forge Admission`, App `6140675`, Forge-only installation `191028169`, `bypass_actors: []`). `qualification/admission/control-stack.ts` coordinates ordered stacks (`[layer_0, layer_1, ...]`) with bounded `--poll` execution so only an eligible bottom layer enters the queue while upper layers stay read-only until landing requires a fresh rebase.
- **Unattended npm publishing** ([release publisher](release-publisher.md)): `forge release issue`, `forge release start` (ML-DSA-65 signed one-time authorization with claim ledger), and `forge release reconcile` (bounded Actions polling plus npm registry readback verification of integrity, dist-tag, and SLSA v1 provenance) are qualified against `@outfitter/forge-publish-canary` ([FOR-74](https://linear.app/outfitter/issue/FOR-74)).
- **GitHub Actions** runs CodeQL, the advisory Ropes Markdown job and, for fork pull requests only, the project check that Buildkite does not build. `npm-publish.yml` stays on Actions because npm trusted publishing accepts only GitHub's identity.

Fresh checkouts use `./scripts/bootstrap.sh` with the exact Bun pin in `.bun-version`. The repository is public under MIT; the package remains unpublished with `private: true`. [Standing delivery authority](../AGENTS.md#standing-delivery-authority) and [owned failure recovery](../AGENTS.md#owned-failure-recovery) govern scoped delivery.

## Next work

| Work | State and next action |
| --- | --- |
| [FOR-39 required gate](https://linear.app/outfitter/issue/FOR-39) & [FOR-40 live acceptance](https://linear.app/outfitter/issue/FOR-40) | Done: required `Forge gate` ruleset (`bypass_actors: []`), merge-queue enforcement, and unresolved review-thread blocking ([FOR-127](https://linear.app/outfitter/issue/FOR-127)) are live and qualified on `main`. |
| [FOR-74 unattended npm publishing](https://linear.app/outfitter/issue/FOR-74) | Done on canary (`@outfitter/forge-publish-canary@0.0.2`, `forge release issue`/`start`/`reconcile`). Production adoption on consumer packages (such as Parks) requires its own approval packet. |
| [FOR-75 automatic admission](https://linear.app/outfitter/issue/FOR-75) | Live 1-PR admission passed on PR `#141`; stack-prefix controller (`control-stack.ts`) is landed on `main` for live stack-prefix qualification. |
| [FOR-77](https://linear.app/outfitter/issue/FOR-77) / [FOR-125](https://linear.app/outfitter/issue/FOR-125) adoption baselines | Small-repo build/test/CI lifecycle speedups are proven on Forge, Climb, Parks, and Ropes; Skillset and Trails baselines remain explicitly held until ready to apply those patterns. |
| Full evaluator in the Worker | The policy in [`forge-gate.json`](../forge-gate.json) (agent review, unresolved findings) and the [Forge gate evaluator](forge-gate.md) are built but not run live. Moving them into the Worker needs a per-pull-request ledger (Durable Object), which also serializes evaluations of one commit. |
| Narrow the App | The Outfitter Forge App is installed org-wide with read access to contents and pull requests. Narrow the install, or confirm it, before requiring the gate on any other repository. |

## Retired

The self-hosted trusted lane (the old [Forge pipeline](https://buildkite.com/outfitter/forge), `forge-trusted` and `forge-project` queues, Beam and UTM workers, and the Buildkite OIDC to Google federation) was retired on 2026-12-07 after the gate moved to the status path ([FOR-73](https://linear.app/outfitter/issue/FOR-73)). Records of that work remain in [buildkite-pipeline.md](buildkite-pipeline.md), [buildkite-lanes-plan.md](buildkite-lanes-plan.md) and the Beam qualification project; treat their live-host and credential details as historical.

## Pilot evidence and recovery records

Use the README's [documentation index](../README.md#start-here) for current references and dated qualification records. [Pilot qualification](pilot-qualification.md), [session closeout](session-closeout.md), and the hosted-review qualification records preserve their original subjects and limits. Per-increment history is retained in Git, merged PRs and the owning Linear issues. [Legacy Forge retirement](legacy-forge.md) records the archived predecessor.

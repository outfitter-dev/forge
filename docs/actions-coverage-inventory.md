# Actions coverage inventory

This maps every GitHub Actions job in Forge to its Buildkite counterpart, or records why it stays on Actions. It is the first step of moving Forge's project checks to Buildkite ([FOR-76](https://linear.app/outfitter/issue/FOR-76)). Nothing here retires a workflow: Actions coverage stays until the Buildkite lane qualifies on the same revisions.

## Jobs

| Workflow | Job | Triggers | What it runs | Buildkite counterpart | Plan |
| --- | --- | --- | --- | --- | --- |
| `ci.yml` | `check` | `pull_request`, push to `main` | `bun install --frozen-lockfile`, `bun run forge check`, then `bun test tests/cli.test.ts` | The project check job: the [project check runner](buildkite-pipeline.md#project-check-runner) runs `forge.json`'s `check` (`bun run check`) and hands its receipt to the gate | Replace once parity holds. The second step is already covered: `bun run check` runs `bun test`, which includes `tests/cli.test.ts`. |
| `ci.yml` | `ropes-markdown` | `pull_request`, push to `main` | `rope check --strict` through `bun run ropes:markdown:report`, advisory (`continue-on-error`) | None yet | Keep on Actions. It is advisory, needs `rumdl` and `lychee` from mise, and `lychee` checks links over the network, which the isolated project account should not need. Revisit when Ropes Markdown becomes a required check. |
| `npm-publish.yml` | `publish` | `workflow_dispatch` from `forge release start` | The Forge-authorized npm publish | None | Deliberate exception. npm trusted publishing accepts only GitHub-hosted Actions, GitLab.com and CircleCI cloud, not Buildkite ([npm docs](https://docs.npmjs.com/trusted-publishers#supported-cicd-providers)). It is release infrastructure, not routine CI. See [release publisher](release-publisher.md). |

## Parity to prove before retiring `ci.yml` `check`

Compare the Actions `check` job and the Buildkite project check on the same head for each case, and record queue time, run time and the operator:

1. A passing PR revision.
2. A failing revision (lint, type or test failure).
3. A canceled run, including cancel-in-progress after a new push.
4. A stale receipt and a missing receipt, which the gate must refuse.
5. A cold start on a fresh worker.
6. A post-merge build of `main`. Buildkite needs a `main` trigger to match the push trigger here.

Retire the job only under an approved cutover, after reading back GitHub's required contexts and confirming no rule still names the Actions context. Rollback is restoring `ci.yml` from the commit that removed it; record that commit.

## Differences to resolve

- The Actions job pins Bun through `.bun-version` with `setup-bun`. The Buildkite project tools directory must use the same pinned Bun, or results can differ.
- The Actions job installs dependencies inside the job. The Buildkite launcher prepares dependencies inside isolation, which is still open work in [Remaining integration](buildkite-pipeline.md#remaining-integration).
- Actions concurrency cancels older runs on the same ref. The Buildkite pipeline needs equivalent cancellation, or the gate must ignore superseded builds.

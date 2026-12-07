# Actions coverage inventory

This maps every GitHub Actions job in Forge to its Buildkite counterpart, or records why it stays on Actions. It records how Forge's project checks moved to Buildkite ([FOR-76](https://linear.app/outfitter/issue/FOR-76)). The Actions `check` job is retired for same-repository pull requests: Buildkite's `forge-check` step runs the same commands and the Forge gate is the only required check on `main`. Fork pull requests keep the same job on Actions, because Buildkite does not build forks.

## Jobs

| Workflow | Job | Triggers | What it runs | Buildkite counterpart | Plan |
| --- | --- | --- | --- | --- | --- |
| `ci.yml` | `check` (retired) | was `pull_request`, push to `main` | `bun install --frozen-lockfile`, `bun run forge check`, then `bun test tests/cli.test.ts` | The [`forge-check` pipeline](gate-service.md)'s settings step runs the same three commands as an unprivileged user on every same-repository pull request, and the Forge gate judges its status | Retired for same-repository pull requests; see [Retirement](#retirement). Fork pull requests run it as `fork-check`, gated by GitHub's usual approval for fork workflows. |
| `ci.yml` | `ropes-markdown` | `pull_request`, push to `main` | `rope check --strict` through `bun run ropes:markdown:report`, advisory (`continue-on-error`) | None yet | Keep on Actions. It is advisory, needs `rumdl` and `lychee` from mise, and `lychee` checks links over the network, which the isolated project account should not need. Revisit when Ropes Markdown becomes a required check. |
| `npm-publish.yml` | `publish` | `workflow_dispatch` from `forge release start` | The Forge-authorized npm publish | None | Deliberate exception. npm trusted publishing accepts only GitHub-hosted Actions, GitLab.com and CircleCI cloud, not Buildkite ([npm docs](https://docs.npmjs.com/trusted-publishers#supported-cicd-providers)). It is release infrastructure, not routine CI. See [release publisher](release-publisher.md). |

## Retirement

Retired on December 7, 2026 under Matt's goal of handing the forge repository to Forge.

- **Enforcement read back first.** The only rule on `main` is ruleset 28955745, requiring `Forge gate` from integration 6101844 with up-to-date branches. No rule named the Actions `check` context, and there is no legacy branch protection.
- **Same revisions, same outcome.** The five qualification cases for the ruleset ran on [forge#111](https://github.com/outfitter-dev/forge/pull/111) ([results](https://github.com/outfitter-dev/forge/pull/111#issuecomment-7491620388)) with both jobs on every head. On the failing head [c91c000](https://github.com/outfitter-dev/forge/commit/c91c000) both Buildkite and the Actions `check` job failed; on the passing heads both passed, or Actions was canceled by a newer push. Earlier, [forge#104](https://github.com/outfitter-dev/forge/pull/104) and [forge#105](https://github.com/outfitter-dev/forge/pull/105) covered rebuilds, cancellation and an older commit. Receipts no longer apply: the gate reads Buildkite's status for the exact head and fails closed when none exists.
- **No `main` build.** Buildkite `forge-check` builds pull requests only. The Actions job also ran on pushes to `main`; that run is dropped. With up-to-date branches required and only squash or rebase merges allowed, the tree that lands on `main` is the tree Buildkite already built on the pull request's head, so a `main` build would repeat the same check. It would only catch drift outside the repository, such as a dependency registry change, which `bun install --frozen-lockfile` on the next pull request also catches.
- **Forks keep Actions.** `forge-check` has fork builds off and the gate refuses fork pull requests, so the `fork-check` job runs the same commands for forks only. It gives contributors feedback; it is not required and grants no merge.
- **Rollback.** Revert the pull request that removed the job (its squash commit is recorded on [FOR-76](https://linear.app/outfitter/issue/FOR-76)). Restoring the job does not make it required; the ruleset is unchanged either way.

## Differences, settled

- **Bun pin.** The Buildkite step installs `bun-v$(cat .bun-version)`, the same pin `setup-bun` read.
- **Dependencies.** Both install with `bun install --frozen-lockfile` inside the job.
- **Superseded runs.** Actions canceled older runs on the same ref. Buildkite may finish an older build, but the gate judges only the pull request's current head, so a superseded result never decides a merge.

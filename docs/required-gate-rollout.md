# Require the Forge gate on main

[FOR-39](https://linear.app/outfitter/issue/FOR-39) makes the "Forge gate" check run required on `outfitter-dev/forge`. The [definition](../examples/github/forge-main-ruleset.json) is checked in with `enforcement` set to `disabled`; activation applies the same payload with `enforcement` set to `active`.

## What the ruleset requires

- A pull request for every change to `main`, with every review thread resolved. No approval count: review is judged elsewhere, and agents land their own reviewed work.
- The `Forge gate` check, accepted only from the Outfitter Forge GitHub App (`integration_id` 6101844). The [gate service](gate-service.md) posts it as a check run on the pull request's head; it passes only when Buildkite's `buildkite/forge-check` status passed, the pull request is ready for review and nothing carries `forge:hold`. The integration ID is the App ID, a public identifier. A check named `Forge gate` from any other App, from Actions or as a commit status does not satisfy the rule.
- Up-to-date branches (`strict_required_status_checks_policy: true`). Buildkite builds the pull request's head, not a merge with `main`, so a pass only covers the base it was built on. Requiring the branch to be current means a change to `main` forces an update, a new head, a new Buildkite build and a new verdict. Forge uses this instead of a merge queue for now: the gate does not handle `merge_group` events.
- Squash or rebase merges, matching the repository settings. No bypass actors, so a broken gate blocks every landing until the ruleset is disabled.

CodeQL and the advisory Ropes Markdown job keep running on Actions but are not required. The Actions `check` job ran the same checks as the Buildkite `forge-check` step and was retired for same-repository pull requests under [FOR-76](https://linear.app/outfitter/issue/FOR-76) (forks still run it on Actions); see [Actions coverage inventory](actions-coverage-inventory.md#retirement).

On December 7, 2026 the repository had no rulesets, no effective rules on `main` and no legacy branch protection.

## Activate

Activation changes repository settings and needs Matt's approval at the time. Before writing, read the current state again; if anything now applies to `main`, stop and bring the difference back for review rather than overwriting it.

```sh
gh api repos/outfitter-dev/forge/rulesets
gh api repos/outfitter-dev/forge/rules/branches/main
```

Create the ruleset from the checked-in payload with enforcement switched on, and record the returned ID:

```sh
jq '.enforcement = "active"' examples/github/forge-main-ruleset.json \
  | gh api -X POST repos/outfitter-dev/forge/rulesets --input - --jq .id
```

Treat an uncertain write as unknown: list the rulesets before retrying, and match by the recorded numeric ID, never by name. Then read back the stored definition and the effective rules on `main`, and confirm the required check names `Forge gate` with `integration_id` 6101844 and that there are no bypass actors.

## Qualify

On a throwaway forge pull request, observe and record each case:

1. A draft with a passing build cannot merge; marking it ready lets it merge once the gate passes.
2. Adding `forge:hold` blocks merging within seconds; removing it unblocks.
3. A failing build blocks merging.
4. After `main` moves, the stale branch cannot merge until it is updated and the new head passes.
5. A check named `Forge gate` posted by anything other than App 6101844 does not satisfy the rule (for example a check run from an Actions workflow on a test branch).

[FOR-40](https://linear.app/outfitter/issue/FOR-40) carries the wider live qualification.

## Roll back

Disabling the ruleset removes the requirement at once and keeps its definition for diagnosis:

```sh
gh api -X PUT repos/outfitter-dev/forge/rulesets/RULESET_ID -f enforcement=disabled
```

Disable the ruleset before rolling back or pausing the gate Worker; otherwise a missing check blocks every pull request. Re-enable only after the failure is fixed and Matt approves again.

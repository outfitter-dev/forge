# Forge

Shared engineering automation for repositories with explicit product policy and authority, including `outfitter-dev` and personal `galligan` consumers. Forge is intended to house reusable GitHub Actions, Buildkite integration, worker setup, local CI operations, and future Dagger or Turbo integration where useful. The repository is public under MIT. [Public-readiness preparation](docs/public-readiness.md) records the earlier distribution decision and preservation work.

Some historical evidence links target private repositories or Linear records and may be unavailable to outside readers. They remain provenance references, not public dependencies or promises of access.

[Standing delivery authority](AGENTS.md#standing-delivery-authority) governs routine scoped PR/check/review/eligible merge and the exceptions requiring Matt’s decision. [Owned failure recovery](AGENTS.md#owned-failure-recovery) assigns non-passing work to an accountable owner and next action. Explicit task holds and evidence/trust requirements remain.

Forge owns engineering workflows and evidence. [Ranger](https://github.com/outfitter-dev/ranger) owns the Pi agent harness and agent behavior. Product repositories retain their actual test/build commands and build graphs. Shared implementation does not imply shared credentials or authority.

The first operation is a [pure deterministic evidence evaluator](docs/evidence-evaluator.md) for PR and merge-group qualification. It returns six structured gate decisions from normalized evidence and explicit policy, with offline tests for passing, blocked, and invalid input. It performs no collection, reporting, or landing actions. A [local JSON CLI](docs/evidence-cli.md) invokes the same operation: `bun run evaluate examples/evidence/passing-pr.json --policy examples/evidence/policy.json`. A named [CI qualification step](docs/evidence-cli.md#ci-adapter-qualification) exercises that entry point through the same offline subprocess suite.

[Immutable npm evidence](docs/npm-evidence.md) adds registry-metadata classification and bounded read-only observation of a product-supplied publication set. It preserves integrity conflicts, partial propagation and unavailable evidence; its provenance checks validate references, not authenticated producers. It includes no publisher or network implementation.

[Package artifact validation](docs/package-artifact-validation.md) evaluates actual packed-file/manifest evidence and revision-bound clean-consumer checks against an explicit product contract. Offline disposable-package tests exercise installation, runtime imports and type resolution; product owners retain their packaging and source-versus-built choices.

[Pure release-policy routing](docs/release-policy.md) adapts block/none/manual/auto intent classification under explicit product safety, channel and CI requirements. It preserves exact subject/policy bindings and grants no publishing or approval authority.

[Generated-release diff assessment](docs/generated-release-diff.md) checks complete, revision-bound path/status evidence against explicit product manifest/changelog pairs and deletable changeset paths. It qualifies file roles without claiming that modified content is a valid version bump.

[`forge release version`](docs/release-version.md#local-cli) checks literal version progression and product-declared destination tags from two local JSON files. Malformed versions block; valid build metadata preserves prerelease routing and cannot alone establish a newer version.

[Offline release composition](docs/release-composition.md) demonstrates explicit product mapping of diff/version/artifact/npm outcomes into required and auto-only release assessments, including manual-path blockers and the remaining minimum for a real consumer trial.

[Pull request collection](docs/pull-request-collection.md) reads one pull request's live state twice through injected reads and returns the pull-request part of the evaluator's evidence only when both passes agree. A separate read-only transport supplies those reads from GitHub's API with a token and a `fetch` its caller passes. Neither obtains a token; `forge gate` is the command that runs them.

The [review ledger store](docs/review-ledger-store.md) keeps the per-pull-request entry a collection starts from and returns: one owner-only file per pull request, strictly validated on every read and write, and replaced atomically only if it is still the entry the collection read. It does not authenticate who wrote the file.

[Forge gate](docs/forge-gate.md) is the one command that answers, for one pull request, whether it passes the six gates: `forge gate` reads the review ledger, collects the pull request from GitHub with a token from `FORGE_GITHUB_TOKEN`, stores the ledger, joins `forge check` receipts, optional collected Codex evidence and supplied agent-review evidence, and prints the evaluator's result as one JSON document with a matching exit code. It reports and does not block: it posts no status, merges nothing, and no lane or repository rule uses it yet. It cannot verify where its policy, receipts or review evidence came from. Forge’s own policy file, [`forge-gate.json`](forge-gate.json), exists and no lane reads it yet; production-lane adoption remains pending. [FOR-37](https://linear.app/outfitter/issue/FOR-37) records a qualified read-only source observation on Forge PR 26, including two complete collections and local ledger CAS at trusted source `452529cf45b5348b5f931cb0302cb243f224de69`. The old summary predates the new snapshot, so both observations correctly remain unavailable with unknown independence.

Forge's own pull requests are made as [Climb](https://github.com/outfitter-dev/climb) stacks. [`climb.toml`](climb.toml) sets Climb's checks phase to `bun run forge check`, so `climb commit`, `climb submit` and `climb rename` run the same check as the pre-push hook and CI, and save nothing when it fails. See [Forge check](docs/forge-check.md#climb-runs-the-same-check).

[Climb member worktree qualification](docs/climb-consumer.md) exercises the direct library creation operation against an immutable trusted source revision with disposable local repositories.

## Foundation status

This is an unpublished package, not a deployed automation platform. `package.json` retains `"private": true` to prevent incidental package publication; source visibility and npm publication are separate decisions. Source licensing is MIT; see [LICENSE](LICENSE). It includes Bun **1.4.4** with native typechecking, oxlint **1.93.0**, oxfmt **0.78.0**, Ultracite **8.1.1**, exact dependencies with a lockfile, and CI. `src/index.ts` exports the evaluator with its validation boundary and evidence contract, and the npm evidence, package artifact, release policy, generated-release diff, release version, verification evidence, pull request collection, GitHub pull request read and review ledger store (`readReviewLedger`, `replaceReviewLedger`) operations. `src/forge-cli.ts` is the `forge` command, with [`check`](docs/forge-check.md), [`gate`](docs/forge-gate.md) and the offline [`buildkite pipeline`](docs/buildkite-pipeline.md) graph emitter. Offline tests cover evidence evaluation and checkout bootstrap behavior.

```sh
bun install --frozen-lockfile
bun run forge check
```

The commands check lint with oxlint (warnings fail), formatting with oxfmt, strict types with `bun check --no-script`, and Bun tests. Lint and formatting use Ultracite presets with Markdown prose wrapping disabled. [Tooling qualification and editor guidance](docs/tooling.md) records the accepted Ranger reference, strict/config-file checks, and the decision to omit a separate editor TypeScript pin. Run `bun run format` to apply formatting. [Forge check](docs/forge-check.md) invokes the existing `bun run check` aggregate from explicit `forge.json` configuration and records local execution observations. CLI, direct hook qualification and CI use that same operation; receipts do not authenticate a producer or skip CI. [Verification evidence](docs/verification-evidence.md) is a separate pure operation that derives lint, test and build gate evidence from those receipts under a check mapping the trusted caller supplies. Hooks are configured without installation during dependency setup; activation requires checkout-owner coordination. No secrets or global machine setup are needed.

## Advisory Markdown check

Forge pins `@ropes/cli@0.1.0-canary.5`. With Bun and mise available, run this check from the repository root after bootstrap.

```sh
mise install
mise exec -- bun run ropes:markdown
mise exec -- bun run rope explain docs/session-closeout.md
```

The pinned rumdl checks Markdown style and Lychee checks local links offline. The dated session closeout keeps its original prose and still gets local link checks. The initial [ROPE-19 baseline](https://linear.app/outfitter/issue/ROPE-19) covered 42 Markdown files and reported one list-spacing finding in `docs/review-ledger-store.md`, with all checks completing.

To regenerate the managed Markdown files, bootstrap the [Ropes source used for these configs](https://github.com/outfitter-dev/ropes/tree/80a209abeb53118d7ced0d5938f6db3628131338), set `ROPES_SOURCE` to the absolute path of that checkout, and run `mise exec -- bun "$ROPES_SOURCE/packages/cli/src/cli.ts" doctor --fix` from Forge.

The GitHub **Ropes Markdown (advisory)** job reports findings in its log and runs alongside `bun run forge check`. The job reads JSON from Ropes and validates it with the matching core parser before rendering the human report. Run `mise exec -- bun run ropes:markdown:report` to exercise the same path locally. Both commands keep Ropes’ exit codes so you can distinguish findings from an incomplete check.

## Start here

[Implementation handoff](docs/handoff.md) records the current milestone, open decisions and next owners. The immediate milestone is FOR-38's first live trusted Buildkite gate on a Forge pull request.

### Governing guidance

- [Design tenets](docs/tenets.md) govern construction and modularity.
- [Automation contract](docs/automation-contract.md) governs evidence, authority, trust boundaries and adoption.
- [Repository instructions](AGENTS.md) govern development, delivery authority and failure recovery.

### Current references and plans

- [Forge check](docs/forge-check.md), [Forge gate](docs/forge-gate.md) and [Buildkite pipeline](docs/buildkite-pipeline.md) describe the implemented commands and their adoption limits.
- [Review ledger store](docs/review-ledger-store.md) and [pull request collection](docs/pull-request-collection.md) define collection and persistence contracts.
- [Review evidence readiness](docs/review-evidence-readiness.md) records the live reporting surfaces, existing coverage proofs and the completeness decision needed by the trusted lane.
- [Canonical CI and release patterns](docs/ci-release-patterns.md) records extraction choices and product ownership. [Release composition](docs/release-composition.md) identifies the remaining consumer qualification.
- [Buildkite lane configuration](docs/buildkite-lanes-plan.md), [worker lifecycle](docs/worker-lifecycle-plan.md), [configured-bot findings](docs/configured-bot-findings-proposal.md) and [human approval qualification](docs/human-approval-qualification.md) retain plans and decisions awaiting adoption.

### Dated qualification and historical records

- [Hosted review command qualification](docs/codex-command-qualification.md), [guidance qualification](docs/codex-guidance-qualification.md) and [Devin findings discovery](docs/devin-findings-discovery.md) record the tested provider boundaries.
- [Pilot qualification](docs/pilot-qualification.md), [session closeout](docs/session-closeout.md) and [tokens shadow trial](docs/tokens-shadow-qualification.md) preserve the original experiments and their limits.
- [Tooling qualification](docs/tooling.md), [distribution qualification](docs/distribution-qualification.md), [public-readiness preparation](docs/public-readiness.md) and [legacy Forge retirement](docs/legacy-forge.md) retain setup and preservation evidence.

The previous project named Forge is archived at [outfitter-dev/forge-old](https://github.com/outfitter-dev/forge-old). Its durable multi-agent operating-model design is historical material, not the specification for this new project. Existing `outfitter-dev/actions` and the Buildkite pilot remain operational; migration is explicit future work.

## Checkout and worktree setup

Install the Bun version in `.bun-version` and make it available on `PATH`, then run `./scripts/bootstrap.sh` (or `bun run bootstrap`). The script resolves its own checkout, validates the exact Bun version, and runs `bun install --frozen-lockfile`. It is safe to repeat and reports installation failures without changing the lockfile or your global runtime. Run `bun run forge check` afterward to verify the checkout through the same command used by CI.

BB managed worktrees invoke `.bb-env-setup.sh`; Codex environment setup invokes the same bootstrap through `.codex/environments/environment.toml`. For a plain Git worktree, run the script explicitly after creation. Setup is repository code: run it only for a revision you trust, without privileged orchestration credentials.

Each worktree installs its own `node_modules`; bootstrap rejects a symlink rather than mutating another checkout's dependencies. `.worktreeinclude` intentionally has no copy patterns because development needs no local secrets or state. Git supplies tracked files. Worktree tools that support this convention may copy explicitly listed ignored files in the future; ordinary `git worktree add` does not consume it. No teardown hook is needed: setup creates only ignored dependencies inside the worktree, whose removal remains the worktree manager's responsibility.

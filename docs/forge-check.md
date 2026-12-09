# Forge check: explicit commands and local observations

`forge check` runs one declared project command. Forge's first consumer declares its existing `bun run check` aggregate; product scripts and task graphs continue to own ordering and parallelism. The evidence evaluator and its `bun run evaluate` interface are unchanged. This command does not invoke review providers or implement Ranger's recovery loop.

## Invocation and configuration

From the repository root, after `./scripts/bootstrap.sh`:

```sh
bun run forge check
bun run forge check --config forge.json --base <full-commit-object-id>
bun run forge check --config examples/checks/forge-linux-v2.json --check typecheck
bun run forge check --config examples/checks/forge-linux-v2.json --check test
bun run check:hook
```

The same noninteractive command works in an agent session and the CI `check` job. CI still executes checks on every run; a local receipt never skips it. The separate existing evaluator CLI qualification step remains intact.

The existing version 1 declaration keeps exactly these fields:

```json
{
  "schemaVersion": 1,
  "repository": "outfitter-dev/forge",
  "check": { "id": "check", "command": ["bun", "run", "check"] }
}
```

The command is an argument vector, without implicit shell expansion. Explicitly call a shell or a product script when needed. Version 1 keeps its existing single aggregate command and no-selector behavior. Unknown keys and versions are invalid. Repository and check identifiers are bounded labels; do not put secrets in configuration. Receipts store argument-vector and config digests, not argument text. Paths supplied with `--config` resolve against the caller's working directory. Arguments are not taken from CI environment variables implicitly.

Version 2 replaces `check` with a nonempty `checks` array. The [two Linux check fixture](../examples/checks/forge-linux-v2.json) declares independent `typecheck` and `test` commands while the root `forge.json`, hooks, Climb and existing aggregate CI remain on version 1. Each v2 check has exactly `id`, `command` and `requires`; `requires` has exactly `os`, `arch` and `toolchains`.

```json
{
  "schemaVersion": 2,
  "repository": "outfitter-dev/forge",
  "checks": [
    {
      "id": "typecheck",
      "command": ["bun", "run", "typecheck"],
      "requires": { "os": "linux", "arch": "x64", "toolchains": ["bun"] }
    },
    {
      "id": "test",
      "command": ["bun", "run", "test"],
      "requires": { "os": "linux", "arch": "x64", "toolchains": ["bun"] }
    }
  ]
}
```

Use `--check <id>` to execute exactly one declared command. Multiple v2 checks without a selector fail before admission with `check-selection-required`; an unknown selector yields `check-id-not-found`. A one-check declaration of either version can omit the selector. Version 1 also accepts its matching explicit ID. Array order creates no dependency or implicit aggregate, and no check is silently skipped because of the local platform. Selection also composes with the existing `--hermetic` option; both flags can be used in either order.

Version 2 accepts 1–64 unique check IDs, each 1–200 ASCII letters, digits, dots, underscores or hyphens, beginning with a letter or digit. Its repository is an owner/name pair of at most 200 characters. Both versions retain argv bounds of 1–128 strings, at most 8192 characters each, no NUL and a nonempty executable. Version 1 keeps its previous bounded-label syntax. Unknown fields and configurations mixing `check` with `checks` are invalid. Queue, launcher, credential, provider and fallback selectors are excluded at every declaration level.

The initial capability catalog accepts `linux` or `darwin`, native architecture `x64` or `arm64`, and the toolchain name `bun`. Toolchain names are unique; an empty list explicitly requests no additional toolchain. Paths, URLs, version selectors and uncatalogued toolchains are invalid. These fields declare product needs. They select no infrastructure and grant no credentials. The local command still records the actual runtime in the existing version 1 command receipt; it does not attest that declared native capabilities were satisfied. Trusted plan admission, route matching and per-check receipt verification belong to the later pilot slices. [FOR-118](https://linear.app/outfitter/issue/FOR-118) implements this boundary under the [accepted design](https://linear.app/outfitter/document/accepted-design-forge-multi-check-declarations-and-capability-routing-042901ae4f45).

`--base` takes an explicit full commit object ID available locally. Supply the intended PR base, or the preceding layer's commit for a stack layer. Forge records that base and its actual merge-base with HEAD. An absent base is `null`, meaning not supplied, never inferred applicability to a PR. Missing objects or merge-base fail before command admission. Stack orchestration, fetching and rebasing belong to callers.

## Hooks are configured; activation is explicit

The pinned lefthook dependency and `lefthook.yml` configure pre-push to run the same `bun run forge check`. There is no duplicate full pre-commit check. `check:hook` invokes `lefthook run pre-push --no-auto-install --force`, allowing qualification without changing shared Git hooks. Neither command calls another hook or `forge check` recursively: the declared command remains the existing `bun run check` task graph.

`trustedDependencies: []` prevents Bun's default trust list from executing Lefthook's automatic hook-install postinstall. Frozen dependency installation and bootstrap must not activate Git hooks. On an isolated fresh Git fixture, plain `bun install --frozen-lockfile` reports a blocked postinstall and creates no pre-push hook. Explicit checkout-owner activation uses `bunx --no-install lefthook install` after coordinating linked worktrees; Git normally shares the hooks directory between them. Do not claim automatic hooks are active from configuration or direct hook qualification alone. The executable adapter is tested without installing shared hooks.

## Climb runs the same check

[`climb.toml`](../climb.toml) sets Climb's `checks.command` to `bun run forge check`. `climb commit` runs it before saving a commit, and `climb submit` and `climb rename` run it before anything leaves the machine. A failing check saves and pushes nothing. Climb passes no `--base`, so these receipts record a `null` base. Climb runs the command in the worktree with the caller's environment, as a Git hook would, so run it only in a worktree whose contents you trust.

## Framing, paths and exit codes

For a syntactically valid invocation, machine stdout is exactly one JSON object with `kind: "forge-check"` and `schemaVersion: 1`. Its TypeScript contract is [`CheckReceipt`](../src/check-types.ts). Invalid CLI syntax emits a separate `forge-check-input-error` discriminator and exits 2. Missing, malformed or unsupported output is not a valid nonpassing receipt.

Both child stdout and stderr stream to the caller's stderr; stdin is closed. Forge neither persists command output nor copies arbitrary exception text into receipts. Native output is untrusted and can contain secrets printed by project code; callers must protect their terminal/CI logs. The receipt uses fixed bounded diagnostic codes. It captures no environment, hostname, credential values or transcripts.

| CLI exit | Meaning |
| --- | --- |
| 0 | Command exited 0, before/after evidence is stable, final record published. |
| 1 | Observed command failure, or successful command with changed/unknown evidence applicability. |
| 2 | Invalid invocation/config/source, or command could not start. |
| 3 | Receipt setup/publication failed; no durable final record is claimed. |
| 4 | Execution completion is unknown if the process can still report it. |
| 130 | Cancellation was requested and terminal attempt observation was recorded. |

Recording failure takes precedence over other CLI exits. Child exit codes remain in `exitCode`; they are not CLI exit codes. Forced termination of Forge itself may produce no JSON and a host/shell signal exit instead of 4. Consumers must treat absent final output as unknown, not retry permission.

## Storage lifetime and readers

Receipts live at `<worktree-git-directory>/forge-check/<receiptId>/receipt.json`, outside Git's tracked files. A linked worktree uses its own Git administrative directory, not the common Git directory. Removing the linked worktree removes its receipts; another worktree at the same commit does not share that receipt store, and a fresh clone starts without those receipts. If Git cannot resolve an administrative directory, as in a non-colocated Jujutsu workspace, the command reports `receipt-write-failed` and exits 3 before running the project command; there is no Jujutsu fallback.

Receipt directories and files request owner-only permissions. Publication writes an exclusive temporary file and renames it atomically. `recording.state: "persisted"` describes successful publication, not authentication or fsync/crash durability. The returned path is an informational local reference, not authority to read an arbitrary file. `forge check` does not transport or import receipts.

[Forge gate](forge-gate.md#invocation) reads the files its caller supplies with `--receipt`; it does not discover receipts or follow their embedded `recording.path`. The [Buildkite verifier](buildkite-pipeline.md#project-receipt-verification) checks supplied bytes against the trusted runner's stdout capture, not against the project worktree's copy. A caller that retains a receipt beyond the life of a worktree or CI checkout must handle that transfer at the trusted boundary.

The review ledger is separate. The gate caller must provide an absolute `--state` directory outside checkouts and job workspaces. There is no default or environment override, and the ledger does not share the check receipt directory.

## What the record establishes

The receipt has a fresh `receiptId`, claimed repository/check identity, command/config digests, runtime Bun/platform/architecture, timestamps and elapsed milliseconds. `sourceBefore` and `sourceAfter` record HEAD/tree, optional base/merge-base, the index digest and a digest of tracked plus nonignored untracked working files. Working bytes, modes, symlink targets, deletions, staged state and nonignored untracked content affect identity. Counts and dirty flags make coverage explicit without recording filenames or contents. Ignored files are excluded; symlink targets outside the checkout are not read, and submodules fail as unsupported coverage. Source observation also refuses any `assume-unchanged` or `skip-worktree` index entry, including those created by sparse checkout, even when the entry has unchanged bytes. Before admission this yields `source-unavailable`, `outcome: "not-run"`, `evidence: "unknown"` and CLI exit 2. If such an entry appears during the command, the final source observation is unavailable and the receipt cannot qualify as stable evidence. Runtime dependencies, ignored artifacts and the inherited environment are not fingerprinted. This is not a hermetic execution proof.

Config bytes are observed before and after execution separately. `evidence: "stable"` means those endpoint observations agree; it does not establish that no transient mutation occurred between them or that all runtime inputs were covered. `changed` and `unknown` cannot produce CLI success. Command facts remain intact: exit 0 with changed source is `outcome: "passed", exitCode: 0, evidence: "changed"`, with CLI exit 1. New source, base, config or command identity requires fresh applicable evidence. No pass inheritance or receipt reuse is implemented.

Before spawning, Forge publishes an incomplete record with `admission: "unknown"`, `completion: "unknown"` and no finish time. This conservatively covers interruption between spawn and observation/publication. Reopening that record never proves whether code ran or completed. `admission: "started"` is set only after the process spawn event. `completion: "observed"` means a terminal **attempt** outcome was observed; for spawn failure no child existed. A request to cancel is distinct from observed termination. On supported POSIX hosts, SIGINT/SIGTERM is forwarded to the child's process group, with SIGKILL after two seconds if the leader has not exited. If the leader exits earlier during cancellation, Forge immediately sends SIGKILL to any remaining group members before retiring the escalation timer. This bounds cancellation cleanup, not recovery retries. Escaped/detached descendants and a killed parent require host supervision; Forge is not a process sandbox.

These are project-code observations from the caller's authority. Project commands inherit the caller's environment and filesystem access. Invoke them without privileged orchestration credentials; this command grants no credentials and provides no sandbox. CI checkout continues to disable persisted Git credentials. Repository identity is a claim from explicit config: a future consumer must compare it, the source/base, command/config and runtime against its own trusted expectations. Neither matching hashes nor a recorded receipt authenticate a producer. No signing key, trusted-key policy or gate receipt reuse is introduced here, and `forge check` itself does not feed the evaluator: [verification evidence](verification-evidence.md) is a separate pure operation that derives gate evidence from receipts a trusted caller supplies.

## Observed examples and next owner

These cases are exercised in offline credential-free subprocess fixtures. The examples show distinguishing fields, not complete receipts; full fields are declared in `src/check-types.ts`.

| Observation | Receipt fields | CLI | Next owner/action |
| --- | --- | --- | --- |
| Command succeeds | `started / observed / passed`, `exitCode: 0`, `evidence: stable` | 0 | Caller continues its existing gates; CI still runs. |
| Ordinary failed test | `started / observed / failed`, nonzero `exitCode`, `cause: unclassified` | 1 | Author/Ranger diagnoses with evidence; exit alone establishes no flakiness. |
| Declared formatter fails | Same failure facts, formatter's declared check ID | 1 | Author/Ranger determines whether a bounded repair is authorized; no automatic edit authority. |
| Executable cannot start | `not-started / observed / not-run`, null exit, `command-start-failed` | 2 | Caller diagnoses local command/setup; no transient cause is inferred. |
| Invalid config or unavailable source | `not-started / observed / not-run`, fixed diagnostic | 2 | Project owner repairs config or caller supplies applicable source/base. |
| Exit 0 changes source/config | `passed`, `exitCode: 0`, `evidence: changed` | 1 | Author/Ranger reconciles the changed subject and obtains fresh evidence. |
| SIGTERM, child gracefully exits 0 | `canceled`, `cancellation: SIGTERM`, `exitCode: 0`, null observed signal | 130 | Caller honors cancellation; it is not a generic retry. |
| SIGTERM, child ignores it | `canceled`, request SIGTERM, observed `signal: SIGKILL` | 130 | Caller handles cancellation; process termination is separate from its cause. |
| Forge forcibly interrupted | Initial record stays `unknown / unknown / unknown`, finish null | No final output | Caller reconciles delivery/completion and any remaining processes before choosing an action. |
| Receipt publication fails after exit 0 | `passed`, `exitCode: 0`, `recording: {state: failed, path: null}`, `receipt-write-failed` | 3 | Caller repairs local artifact storage and reconciles execution; never replay solely to obtain a receipt. |

Every cause is currently `unclassified`; this producer has no evidence rule establishing transient infrastructure or flaky-test categories. Ranger owns classification, evidence-backed bounded retry/repair/review/refresh/diagnosis, and separate cause/result lineage with changed-subject identity. Cancellation and delivery certainty are independent facts. Ranger retains handoff ownership until accepted; unresolved contract decisions go to the engineering owner. The FOR-26 review contract remains the review evidence contract, with no second fallback ladder here.

## Verification scope

`bun run check` exercises config validation, command failure/admission, identity changes, source coverage, PR/stack-layer bases, cancellation, interruption, publication failure and adapters. Direct CLI and lefthook invocation use the same declared operation; CI invokes it and retains its named evaluator fixture qualification. Local receipts are observations only. This slice does not qualify external consumers, deploy workers, publish packages, change repository visibility/access, or resume the parked tokens trial.

## Trusted multi-check plans

`freezeCheckPlan` in `src/check-plan.ts` freezes the required definitions from an independently collected base declaration and trusted adoption profile. The plan binds the repository, head, base, subject kind, exact configuration bytes, policy revision, required IDs, commands, native capabilities, toolchain pins, isolation and route provenance. The profile's ordered eligible routes retain the trusted fallback order. Missing compatible routes produce an unavailable result. A proposed removal, rename, command change or capability change produces `policy-change-needed` while preserving the original required definitions.

The caller owns authentication and collection. Read trusted configuration from the admitted base Git object and policy from trusted orchestration outside the proposed checkout. A path name or matching digest supplies no provenance. The optional `VerifiedCheckPlanApproval` is an already authenticated owner decision bound to the exact repository, head, base, subject kind, proposed configuration digest and policy digest. An ordinary declaration edit cannot create that approval. A changed head, base, config or policy needs a newly bound plan and approval.

The plan's `configDigest` identifies the protected configuration used for the selected commands. `proposedConfigDigest` records the proposal independently. A runner must execute those frozen commands using the protected configuration; selecting the proposal's edited command by ID would break the trust boundary. The v1 compatibility profile supplies explicit legacy capabilities and retains the original argv. Shape validation and plan creation do not authenticate a check result or authorize publication. Per-check evidence verification and hosted shadow qualification own those later boundaries.

## Fresh nested checks

[Fresh verdicts and reusable outputs](fresh-checks.md) records the cache policy, per-adapter Ropes reporting and the two-attempt authoritative execution review. A new outer receipt alone does not establish fresh nested lint or test execution.

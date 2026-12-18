# Fresh verdicts and reusable outputs

[FOR-83](https://linear.app/outfitter/issue/FOR-83) separates reusable build outputs from evidence that a required check executed. A fresh Forge receipt or CI job ID alone does not establish that nested tasks ran. A task runner can restore a prior verdict and its logs inside a new job.

## Reuse policy

Required verdict tasks execute on every check attempt: tests, lint, formatting validation, typechecking, security validation, review and the aggregate check itself. Do not restore their success, task results or terminal output as current execution evidence. The rule applies to nested tasks and delegated scripts, regardless of their names.

Dependency downloads may be reused with frozen dependency pins and integrity verification. Artifact-only compilation outputs may be reused under the consumer's approved source, toolchain and integrity policy. If a build is itself a required validation verdict, disable its task cache or separate fresh validation from artifact production. Restored artifacts must not overwrite source, check configuration, harnesses or evidence records. This policy neither provisions a cache nor approves a cache service.

## Forge's authoritative check

`forge.json` still declares the v1 `bun run check` aggregate. It runs the existing Ropes scan, strict typecheck and Bun test suite. Buildkite `forge-check` remains authoritative; the Linux shadow fixture does not replace it. The settings-defined Buildkite command installs frozen dependencies, runs `bun run forge check`, then runs `bun test tests/cli.test.ts`. No cache wrapper is introduced here.

`bun run rope:check` scans the whole repository once, Markdown included. `scripts/rope-check.sh` requests the installed Ropes JSON protocol and prints both its usual verbose report and normalized actual adapter/status counts, including clean Oxlint steps. It retains Ropes' native exit status, including incomplete scans, missing binaries and signal-derived failures. `report_exit` describes instrumentation separately; a reporting failure does not replace the native scan verdict. The separate evidence qualification below rejects missing or failed instrumentation. No extra lint scan or new mandatory gate is introduced.

The installed `@ropes/core@0.3.1` Oxlint adapter directly launches the installed Oxlint binary, validates its JSON and checked-file coverage, and returns actual step outcomes. The reporter uses that package's supported `parseResult` decoder, including compact passed-batch results. Protocol validation does not authenticate the producer; only trusted collection from the authoritative job binds these lines to an execution. Saved `rope inspect` reports and copied terminal output are not fresh execution proof.

## Consumer example

[`examples/cache-policy/turbo.json`](../examples/cache-policy/turbo.json) illustrates Turborepo 2.x configuration. Its artifact-only `build` task may cache `dist/**`; `lint`, `test` and `typecheck` have `cache: false`. Do not run this example as permission to enable a cache. Turborepo defaults task caching to true, and an empty `outputs` list still permits cached log/verdict replay. See the [configuration reference](https://turborepo.dev/docs/reference/configuration) and [caching behavior](https://turborepo.dev/docs/crafting-your-repository/caching).

Review the consumer's resolved execution graph using its pinned Turbo CLI, rather than grepping the root configuration:

```sh
TURBO_TELEMETRY_DISABLED=1 bunx --no-install turbo run lint test typecheck --dry=json > /tmp/verdict-plan.json
jq '[.tasks[] | {taskId, command, cache: .resolvedTaskDefinition.cache}]' /tmp/verdict-plan.json
```

Inventory every required verdict task, including package-specific `package#task` overrides, package configuration inheritance and nested commands. Require the complete expected task-ID set, matching commands and `cache: false` for each verdict task. Check filters, affected-only selection and nested wrappers separately: disabling a cache does not schedule an omitted task or prevent a nested runner replay. Reject unknown, missing or duplicate expected tasks and unsupported resolved-plan shapes.

For a repeatable negative control, in a disposable consumer copy change only its `test` definition to `{"outputs": []}` and repeat the dry run. The resolved `consumer#test` has `cache: true`, so review must reject it. Restore `cache: false` and require the expected lint/test/typecheck entries all resolve false. The FOR-83 local qualification used Turbo 2.11.14 with a three-script `consumer` workspace and dry runs only; no tasks or cache service were executed. Repeat this comparison independently before accepting a consumer's policy.

## Two-attempt execution review

Freeze the implementation SHA before collecting evidence. An automatic authoritative PR build and a rebuild of that same build can supply two attempts without changing pipeline settings. Inspect the rebuild's original context first; only replay the scoped check command, never an unrelated deployment. Keep raw logs, state and credentials out of Git. Store a concise evidence record in the owning issue or linked qualification document.

For each attempt collect:

1. Repository, exact full SHA, authoritative pipeline URL, build number, job ID, job start/finish window, command and native exit status. Confirm both attempts passed with distinct job IDs and execution windows on the same SHA. Bind any receipt to that SHA and attempt; a new receipt ID alone is insufficient.
2. The actual `bun run check` and Ropes invocations, named Oxlint `passed` count greater than zero, `result_exit=0`, and matching `scan_exit=0 report_exit=0`. Reject absent, malformed, incomplete or mismatched scan reporting. Confirm the paths/toolchain match the audited command and that the installed adapter launches Oxlint, rather than restoring a report.
3. The actual `bun check --no-script` success and `bun test` invocation, current per-test case output and suite totals inside each job window. Distinguish the aggregate suite from the extra evaluator CLI suite. Verify that the named tasks execute on both attempts; an outer successful wrapper cannot substitute for them.
4. All task-runner layers and cache behavior. Reject verdict-task cache hits, restored logs, missing task output, copied evidence from another job or timing outside the current attempt. Buildkite's absence of mounted cache paths supports the provider audit but does not prove nested tasks ran.

An independent reviewer must inspect both authoritative executions and demonstrate that the compliant consumer plan is accepted while the replay-capable negative control is rejected. Recheck evidence when the source, applicable base, task configuration, toolchain or trusted command changes. A local passing fixture establishes reporter behavior, not hosted execution or authorization. Neither this procedure nor two passing runs enables a cache, changes gate authority or admits a PR to a merge queue.

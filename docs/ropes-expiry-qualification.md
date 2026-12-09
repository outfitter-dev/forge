# Controlled Ropes consumer qualification

[ROPE-72](https://linear.app/outfitter/issue/ROPE-72) exercises the Forge receipt boundary and Markdown result consumer against a prepared Ropes core/CLI pair. Run it with Bun 1.4.4 and ast-grep 0.51.3 on PATH. Dependency installation is offline and uses the existing Bun cache. Set `BUN_INSTALL_CACHE_DIR` to a previously populated candidate cache when needed. A missing cached dependency fails setup visibly.

```sh
scripts/qualify-ropes.sh /absolute/core.tgz /absolute/cli.tgz
```

The script installs the exact local archives in a disposable consumer, including an override so the CLI resolves the matching unpublished core. It copies the Forge implementation at the checked revision. The production dependency manifest and lockfile keep their existing pins. The temporary consumer is retained for inspection.

The harness runs the actual Ropes public `check` API under an injected clock through Forge's `runCheck`. The subprocess writes the versioned result outside the fixture repository. Each evaluation removes the prior result before running. Forge observes the fixture's source before and after execution and persists its receipt. The harness reads the actual policy and package manifest around that execution and rejects a changed observation.

Its controlled qualification binds the result to that receipt, source tree, base and merge base, trusted policy digest, package-facts digest, selection, schema, and evaluation instant. It requires three completed normalized verification entries and complete selected-file steps. This binding is local qualification code. Production acceptance and authenticated receipt custody remain the responsibility of the trusted consumer.

The proof observes the following cases.

- An actual advisory finding exits 0 immediately before the inclusive UTC deadline. The completed Forge receipt qualifies for the captured selection.
- That result expires at the deadline with the same tree and merge base. A fresh check produces a blocking finding and exits 1.
- Unsupported schemas, missing selected-file work, missing policy or facts, absent source evidence, future evidence, and explicit simulated checks fail qualification.
- Candidate deadline postponement and pack deactivation can preview a clean result. Restoring the independently captured base policy makes the protected evaluation block.
- Repairing candidate source is evaluated and produces a clean result, while its changed source evidence cannot reuse the original qualification. Changed and missing dependency facts receive fresh evaluations and fail the original facts binding.
- Forge's Markdown report parses and renders both actual v8 outcomes with their matching exits.

The clock and local producer are controlled fixtures. The proof establishes local consumer behavior and preserves the existing production Markdown consumer. The original five pilot proofs are tracked separately in [ROPE-23](https://linear.app/outfitter/issue/ROPE-23).

## December 1 qualification

The controlled consumer passed against Ropes `80a209abeb53118d7ced0d5938f6db3628131338` with the candidate-only `0.1.0-canary.5` version bump. The Forge source base was `c672d8928ca7dac2fcf7ebec809075d013eb7d9f`. The archives had these SHA-256 digests.

- Core `4f02568115f352695619ccb6a77803b3900d8449bca29898804b6a71ed5808aa`
- CLI `5f6b752011d8d7ca2461cbfe8fff885ac8bddb72cd0e297e4c83f59e08c961ce`

The retained consumer contains `qualification/proof.json` with the trusted binding and actual result/receipt captures. Its completed advisory result passed before the inclusive UTC deadline. Reuse failed at the deadline and a fresh check returned blocking findings on the same tree and merge base. Unknown schemas, missing or mismatched adapter coverage, simulated and future results, missing policy/facts, and changed candidate inputs failed qualification. Proposed deadline extension and pack deactivation were previewed while restored trusted policy continued to block. Candidate source repair and dependency edits were evaluated afresh.

This observation exercised a local consumer with a controlled clock. The fixture qualification predicate is deliberately confined to this proof. Production gate adoption and artifact publication require their own decisions. The original pilot checks remain in their existing suites and records.

Hosted CI runs the existing Forge suite. The archive qualification is an explicit local command and records its own result. It also exercises the installed CLI’s JSON and exit-code path. Isolated digest probes reuse the clean passing receipt so that missing or changed fact/policy identity alone must reject qualification.

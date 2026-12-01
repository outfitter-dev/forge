# Controlled Ropes consumer qualification

[ROPE-72](https://linear.app/outfitter/issue/ROPE-72) exercises the Forge receipt boundary and Markdown result consumer against a prepared Ropes core/CLI pair. Run it with Bun 1.4.4 and ast-grep 0.51.3 on PATH.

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
- Forge's Markdown report parses and renders both actual v6 outcomes with their matching exits.

The clock and local producer are controlled fixtures. The proof establishes local consumer behavior and preserves the existing production Markdown consumer. The original five pilot proofs are tracked separately in [ROPE-23](https://linear.app/outfitter/issue/ROPE-23).

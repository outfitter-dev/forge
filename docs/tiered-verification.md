# Tiered and adversarial verification evidence

Forge separates fast inner-loop checks (`static`, `behavioral`) from heavier `adversarial` / deep verification lanes (property/fuzz sweeps, diff-scoped mutation testing, and hermetic sandbox runs) through explicit repository policy.

## Policy and lanes

Under schema version 2, `policy.verificationTiers` declares named checks (`id`), their category (`tier`: `"static" | "behavioral" | "adversarial"`), the blocking lanes on which each check is required (`requiredOn`: `("pull_request" | "merge_group" | "scheduled")[]`, or `[]` for advisory-only checks), and optional thresholds (`minRuns`, `minMutationScore`, `requireSeed`, `requireHermetic`).

- Missing, stale, duplicate, non-passing, or under-threshold evidence for a check required on the evaluated lane fails closed.
- Checks whose `requiredOn` excludes the evaluated lane remain visible in `tieredVerification` as `"not-required"`, `"advisory-pass"`, or `"advisory-fail"` without blocking PR eligibility.
- `evaluateTieredChecks` evaluates any lane directly (including `"scheduled"` deep lanes) without adding a scheduler or test runner to Forge.

## Hermetic check receipts

`forge check --hermetic` executes the declared project check with a scrubbed minimal environment allowlist (`HOME`, `PATH`, `TEMP`, `TMP`, `TMPDIR`, plus optional locale keys) and an isolated `0o700` temporary root removed after execution. The receipt records wall-clock `durationMs` and `sandbox: { mode: "hermetic", scrubbedEnv: true, isolatedTempRoot: true, envKeysDigest }` (digesting only environment key names, never values).

`normalizeTieredCheckReceipts` projects `forge check` receipts into `TieredCheckEvidence[]`, preserving `durationMs` and `sandbox` alongside trusted caller-supplied adversarial metadata.

## Buildkite deep lane

`forge buildkite pipeline` accepts an optional `--deep-queue <queue>` (distinct from `--trusted-queue`) to emit a separate `forge-deep-check` project-role step with `FORGE_BUILDKITE_TASK=deep-check` alongside the fast `forge-check` step. Without `--deep-queue`, the generated two-lane pipeline is unchanged.

# Required check receipts and verdicts

[FOR-120](https://linear.app/outfitter/issue/FOR-120) verifies the two-check Linux shadow pilot against the frozen plan from [FOR-119](https://linear.app/outfitter/issue/FOR-119). `aggregateCheckResults` is the deterministic operation. `runCheckVerdict` invokes it afresh and records the evaluator's actual Bun, OS, architecture, execution identity and timing. The hosted adapter owns authenticated collection and report publication. These operations do not change the live Forge gate.

## Trusted inputs

The caller supplies the complete `CheckPlanResult` returned by trusted admission, including its readiness state. A policy-change-needed or unavailable plan remains nonpassing. The plan identity covers the exact repository, head/base, configuration, commands, requirements, policy and permitted routes.

For every required check, the trusted caller selects one current `CheckAttempt`. The attempt binds the plan, logical check, route, trusted runner source revision and Buildkite organization, pipeline, build, job, queue, step and build source. A provider retry receives a new attempt and job identity. The old attempt is explicitly superseded. Two required IDs cannot share one current attempt or provider job.

The corresponding `BuildkiteCheckJob` comes from independently authenticated provider records. Its producer identity is selected by the trusted collector policy. It is compared with the approved route's identity, and its actual job identity and source revision must match admission. Project-supplied JSON cannot establish those facts.

The protected launcher writes `CheckCapture` outside the project account's writable checkout. It captures the trusted runner's receipt stdout and hashes those exact bytes. Product command output belongs on a separate diagnostic stream. The capture records route and job identity, trusted runner revision, isolation and provenance digests, toolchain profile, native host OS/architecture, process runtime and a fresh execution window. Its execution identity matches the admitted attempt. A matching hash supplies byte integrity. The protected capture boundary and authenticated job/artifact collection supply provenance.

The local `CheckReceipt` remains an observation. It must identify the exact check and command, admitted configuration digest, head and applicable base both before and after execution, stable clean source observations, durable recording, observed completion and a successful exit. Its runtime must agree with the protected capture and pinned Bun version. Native architecture and process architecture are checked separately. An old receipt outside the current capture's execution window is rejected even when its source SHA matches.

## Completeness and attempts

The verdict retains one row per required ID with its current attempt, route, state and fixed diagnostic codes. Missing attempts or results, duplicate current results, stale source/configuration, ineligible provider reruns, malformed capture/receipt, wrong routes and unavailable provenance keep the verdict nonpassing. A green pipeline cannot fill an absent required result.

Authenticated running jobs remain pending. Failures and cancellations retain their own outcome while the other required checks keep their independently observed results. Superseded observations remain in the excluded history and never fill the current result. A pending same-SHA retry therefore displaces the old pass. Results arriving in another order do not alter the verdict.

The verdict identity is deterministic for the same admitted plan, attempts and observations. A publication retry can use that identity to reconcile the same result. Every call to `runCheckVerdict` creates a new execution identity and recomputes the verdict. The caller independently verifies that it invoked the pinned trusted source revision. The returned envelope records a local execution and does not authenticate its own producer.

## Existing receipt code

The legacy `verifyBuildkiteProjectReceipt` enforces one retired `forge-project` step and maps it to the fixed lint/test/build gate set. The current operation reuses the local receipt observation validator and existing commit, UUID and digest primitives. It verifies logical check IDs and current attempts directly, preserving the newer plan and route identities. The retired lane's step name, bootstrap OIDC and host assumptions do not govern this hosted pilot.

## Qualification

Offline tests exercise both required passes, either check failing, cancellation, partial completion, missing and duplicate results, out-of-order delivery, same-SHA retry, superseded results, stale source/configuration, wrong provider/route/runtime, and fresh evaluator execution on publication retry.

The [shadow pilot](https://linear.app/outfitter/issue/FOR-121) must establish the actual protected launcher, authenticated provider/job/artifact collection, Linux native observations and two independent jobs. Fixtures establish the verifier's treatment of those observations. Hosted evidence establishes that the adapter can obtain them. The current CI path remains authoritative throughout that qualification.

## Issued routes and historical receipts

New admitted receipts carry `route: { id, jobId, attemptId }`. The protected supervisor selects this value from the trusted plan and job identity and passes it through `ProjectAdmission` before any project command runs. `runCheck` copies the issued value into its persisted receipt. Project configuration and command stdout supply no route metadata. The Linux shadow supervisor uses the admitted `SHADOW_ROUTE` and Buildkite job ID; the protected capture separately records the same route, job and attempt.

`verifyCheckResult` requires the receipt route to match that protected capture, which is already checked against the trusted attempt, plan and authenticated provider job. A missing route is `receipt-route-missing`; an unissued route or another job/attempt is `receipt-route-mismatch`. Route matching establishes applicability. With matching trusted issuance, the check's command outcome and evidence determine the same passing or failing verdict across routes. Fixture parity covers two route names and supplies no qualification of a second live route.

Version 1 local receipts and historical receipts can omit `route`. The existing `normalizeCheckReceipts` adapter retains its single legacy-route semantics for historical local observations and the retired single-project lane. Its producer/provenance requirements still apply. Both legacy and tiered normalization reject any supplied route field with `route-unverified`, because they have no independently issued route/job/attempt expectation. A route-bearing receipt must retain its issuance metadata through verification; use `aggregateCheckResults`, which rejects route-less receipts. Existing historical artifacts remain readable without converting them into new admission evidence. This change preserves the 64 KiB limit, exact-byte digest and runner exit-code handling.

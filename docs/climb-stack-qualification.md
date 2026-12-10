# Climb stack landing qualification

On December 8, 2026, Climb admitted the passing lower [PR #114](https://github.com/outfitter-dev/forge/pull/114) to Forge's native squash queue. GitHub merged it while the failing upper [PR #115](https://github.com/outfitter-dev/forge/pull/115) stayed open. The generated candidate passed its required Forge gate before landing. A later event turned the landed SHA's check red, which held automatic adoption under [FOR-117](https://linear.app/outfitter/issue/FOR-117) until the December 8 `#121` terminal requalification below closed `FOR-117` (while automatic admission remains tracked under [FOR-75](https://linear.app/outfitter/issue/FOR-75)). The operator then disabled the queue as planned for the bounded trial.

This is live qualification for the scoped [FOR-40](https://linear.app/outfitter/issue/FOR-40) consumer case. [FOR-71](https://linear.app/outfitter/issue/FOR-71) owns queue rollout and the terminal-event repair. The [trial debrief](https://linear.app/outfitter/document/debrief-forge-two-layer-consumer-and-queue-trial-december-7-2026-1a8a8f0ef83b) retains the approval and earlier diagnostic history. All times below are UTC.

## Subject and checks

The lower PR changes this documentation. The upper adds `tests/for-40-stack-probe.test.ts`, whose controlled failure runs on the hosted Linux check lane and passes locally on macOS. The upper first passed its hosted checks before receiving the deliberate failing-test push.

| Subject | Exact head and applicable base | Hosted evidence |
| --- | --- | --- |
| Initial lower #114 | Head `897fd74c9ae6875da9de771f9e1b311176c2b6f3`, base `1b1c666417501be92a556b70f454f4423b69dcf0` | [Buildkite #31](https://buildkite.com/outfitter/forge-check/builds/31) passed. The [draft check](https://github.com/outfitter-dev/forge/runs/146899782139) failed solely for draft state, then the [ready check](https://github.com/outfitter-dev/forge/runs/146900387697) passed on the same head. |
| Initial upper #115 | Head `cca8269e9ce2d12daabddfa14b2529e37169c314`, base `897fd74c9ae6875da9de771f9e1b311176c2b6f3` | [Buildkite #32](https://buildkite.com/outfitter/forge-check/builds/32) passed. Its [draft check](https://github.com/outfitter-dev/forge/runs/146899781753) failed solely for draft state, then the [ready check](https://github.com/outfitter-dev/forge/runs/146900403896) passed on the same head. |
| Deliberately failing upper | Head `e8999ece9c1f7afa87cc9564072e65b789c9b5a3`, base `897fd74c9ae6875da9de771f9e1b311176c2b6f3` | [Buildkite #33](https://buildkite.com/outfitter/forge-check/builds/33) reported 2,757 pass, 2 skip and 1 intentional failure. [Forge gate 146903435049](https://github.com/outfitter-dev/forge/runs/146903435049) failed. |
| Refreshed lower admitted on December 8 | Head `e9dc046341f9dac1cdc5c6a4be108a232f124273`, base `06b73ae147d1fde0298adeae86c5890d661b1aa8` | [Buildkite #43](https://buildkite.com/outfitter/forge-check/builds/43) and [Forge gate 147781973186](https://github.com/outfitter-dev/forge/runs/147781973186) passed. Fresh independent review covered this head and base before admission. |
| Refreshed upper excluded from admission | Head `e83e052408e147ea9688eff18f81cd1678ef70a6`, base `e9dc046341f9dac1cdc5c6a4be108a232f124273` | [Buildkite #44](https://buildkite.com/outfitter/forge-check/builds/44) and [Forge gate 147781887610](https://github.com/outfitter-dev/forge/runs/147781887610) failed. |

The main ruleset applies to `refs/heads/main`. It did not protect the upper PR's original lower-branch base. Forge still posted the upper head's gate, and Climb inspected its checks when selecting the passing prefix. This trial therefore establishes Climb's check-based exclusion for that layer and makes no claim that the main-only ruleset protects arbitrary stacked bases.

## Climb preview and admission

The initial `climb merge --dry-run --json` selected only #114 and stopped at #115 with `why: "checks"` and `detail: "check Forge gate has not succeeded"`. The refreshed admission used the same passing-prefix decision. Its actual `climb merge --json` receipt was:

```json
{
  "command": "merge",
  "data": {
    "layers": [
      { "number": 114, "lands": true, "why": null, "detail": null },
      {
        "number": 115,
        "lands": false,
        "why": "checks",
        "detail": "check Ropes Markdown (advisory) has not succeeded"
      }
    ],
    "mode": "stack",
    "stopped_by": "for-40-stack-upper-probe",
    "target": "main",
    "merged": [],
    "queued": true,
    "target_url": "https://github.com/outfitter-dev/forge/pull/114"
  },
  "ok": true
}
```

This excerpt retains the observed selection and result fields. The command also reported its optional configured gate callback as `skipped`. Climb read GitHub's PR checks for selection. The admission receipt named the advisory Markdown check as its first unsatisfied check while the upper Forge gate also failed. Only #114 entered the queue, at 20:19:38, in position 1. The upper had no queue entry.

The command reported queue admission before landing. Separate GitHub readback confirmed the merge. At `AWAITING_CHECKS`, the queue entry's `headCommit` was `289e6cdf266917db428924c687d5e7f761246c49`. That exact generated SHA became the landed main commit.

## Candidate, landing and terminal failure

| Time on December 8 | Observation |
| --- | --- |
| 20:20:56 | [Buildkite #45](https://buildkite.com/outfitter/forge-check/builds/45) passed on generated SHA `289e6cdf266917db428924c687d5e7f761246c49`. |
| 20:20:59 | Required [Forge gate 147783793382](https://github.com/outfitter-dev/forge/runs/147783793382) passed on the generated SHA. |
| 20:21:10 | GitHub confirmed #114 `MERGED`, with merge commit and main both `289e6cdf266917db428924c687d5e7f761246c49`. |
| 20:21:12 | [Forge gate 147783954185](https://github.com/outfitter-dev/forge/runs/147783954185) failed on the landed SHA. Worker observability correlated this with `github:push.main`, Durable Object generation 70. |
| 20:21:16 | The latest [Forge gate 147784004318](https://github.com/outfitter-dev/forge/runs/147784004318) remained failed with title `Blocked: the live merge candidate could not be qualified`, despite Buildkite #45's success. |

The successful generated-SHA gate and confirmed merge prove the requested lower-only landing. The later failure exposed a terminal reconciliation defect tracked in [FOR-117](https://linear.app/outfitter/issue/FOR-117) as a blocker for [FOR-75](https://linear.app/outfitter/issue/FOR-75), which was subsequently repaired and live-qualified on `#121` below.

## Upper refresh and queue restoration

After the lower landing, #115 was retargeted to main and refreshed to head `46a07cc09fe2d09434452c5ddb343f373eb37421` against base `289e6cdf266917db428924c687d5e7f761246c49`. Only `tests/for-40-stack-probe.test.ts` differed. [Buildkite #46](https://buildkite.com/outfitter/forge-check/builds/46) failed, and [Forge gate 147784616349](https://github.com/outfitter-dev/forge/runs/147784616349) failed at 20:22:10. GitHub readback showed the PR `OPEN`, with no merge queue entry or auto-merge request.

The operator disabled the queue after the trial. Ruleset `28955745` matched its pretrial baseline except `updated_at`, retaining the active main-only PR requirement, resolved-thread requirement, strict up-to-date checks, `Forge gate` pinned to App `6101844` and no bypass actors. These are dated trial observations. Read live settings again before a subsequent rollout.

## December 8 terminal requalification and December 9 consumer follow-up

Two follow-up qualifications closed the remaining terminal and Climb observation gaps without altering the deferred full-evaluator scope below:

- **Terminal reconciliation repair (December 8):** After repairing [FOR-117](https://linear.app/outfitter/issue/FOR-117), Climb admitted documentation [PR #121](https://github.com/outfitter-dev/forge/pull/121) (head `499ec1f5618ce1e64897947743d69efcd94e62f8`, base `cb873d3d8556b3bb4a0cb4cf7d26ae239fe38955`, [Buildkite #50](https://buildkite.com/outfitter/forge-check/builds/50), [Forge gate 147844661534](https://github.com/outfitter-dev/forge/runs/147844661534)) to the singleton queue. Generated and landed SHA `bd5f8b52cca850b744e97c422753d51879ed8867` passed [Buildkite #51](https://buildkite.com/outfitter/forge-check/builds/51) and [Forge gate 147846760953](https://github.com/outfitter-dev/forge/runs/147846760953), merged at 21:54:56, and retained final passing [Forge gate 147847051401](https://github.com/outfitter-dev/forge/runs/147847051401) after queue removal and main-push cleanup, closing [FOR-117](https://linear.app/outfitter/issue/FOR-117) and [FOR-71](https://linear.app/outfitter/issue/FOR-71).
- **Passing-build draft refusal and before/after Climb preview (December 9):** During the [December 9 read-only rehearsal](https://linear.app/outfitter/document/debrief-trusted-route-receipts-fresh-checks-and-read-only-admission-be139a493072) on fresh disposable subjects (closed unmerged: [PR #133](https://github.com/outfitter-dev/forge/pull/133) head `bb9a2f042776e7218487c72f13dd15262ed86ab9` against base `6b4fb0fae657152d60c3f3d95395a8b21a710b6c` / [Buildkite #82](https://buildkite.com/outfitter/forge-check/builds/82), lower [PR #134](https://github.com/outfitter-dev/forge/pull/134) head `ae6634c0d2730ffcbec99dfbf75d7e3748f94985` against base `6b4fb0fae657152d60c3f3d95395a8b21a710b6c` / [Buildkite #84](https://buildkite.com/outfitter/forge-check/builds/84), and upper [PR #135](https://github.com/outfitter-dev/forge/pull/135) green head `b58850980f93ffc0a519d87e1466416d15b35247` against base `ae6634c0d2730ffcbec99dfbf75d7e3748f94985` / [Buildkite #83](https://buildkite.com/outfitter/forge-check/builds/83)), Climb refused passing-build draft subjects (`ordinary-green-draft`, `stack-green-draft`) and selected them after readiness on those exact heads. Before the negative upper push, Climb selected both ready stack layers (`stack-both-green`); immediately after pushing deliberate Linux-failing head `c78f0d655e061a80125a6a522f6d445faf609e5d` against base `ae6634c0d2730ffcbec99dfbf75d7e3748f94985`, Climb excluded the pending upper (`stack-new-head-pending`); after [Buildkite #85](https://buildkite.com/outfitter/forge-check/builds/85) and [Forge gate 148604503276](https://github.com/outfitter-dev/forge/runs/148604503276) failed, Climb explicitly excluded `#135` with `check Forge gate has not succeeded` while keeping `#134` eligible (`stack-upper-failed`).
- **Observed consumer discrepancy:** During the green-upper window on `#135`, Climb withheld the upper because `Ropes Markdown (advisory)` had been canceled; rerunning that advisory check on the same SHA ([run 48385871413](https://github.com/outfitter-dev/forge/actions/runs/48385871413/job/148599541273)) restored selection of both layers. This documents that Climb inspects all surfaced PR checks rather than only the required gate context.

## FOR-40 acceptance and limits

Matt approved qualifying the deployed Worker and preserving the original full-evaluator and trusted-lane requirements as deferred work. The scoped observations are:

| Scenario | Result and limit |
| --- | --- |
| Passing lower, failing upper | Climb admitted only the lower (`#114`). Its generated candidate passed and merged. The upper (`#115`) stayed open, then received fresh failing evidence against landed main. Subsequent `#121` requalification verified terminal green checks after landing. |
| Failing test and new push | On December 7, the deliberate upper push on `#115` changed a passing head into a failed Buildkite result and failed Forge gate, and Climb excluded it (repeated on the refreshed December 8 head). On December 9 (`#134` / `#135`), Climb captured the complete before/after sequence: both layers selected when green (`stack-both-green`), pending upper excluded immediately on push (`stack-new-head-pending`), and failing upper excluded on `Forge gate` after [Buildkite #85](https://buildkite.com/outfitter/forge-check/builds/85) (`stack-upper-failed`). |
| Passing-build draft and ready | On December 7, both original `#114` / `#115` heads passed Buildkite, failed solely for draft state, and passed the gate after readiness without a new commit. On December 9 (`#133` and `#134` / `#135`), Climb directly refused passing-build drafts (`ordinary-green-draft`, `stack-green-draft`) and selected those exact heads after readiness. |
| Hold and removal on the same head | The [December 7 PR #111 receipt](https://github.com/outfitter-dev/forge/pull/111#issuecomment-7491620388) records failure within 5 seconds and recovery within 10 seconds at `5b4fefd49eceab87c16f3aed0efc61f5ba118c34`. The later [hold check](https://github.com/outfitter-dev/forge/runs/146995815358) and [release check](https://github.com/outfitter-dev/forge/runs/146996016927) cover lower head `897fd74c9ae6875da9de771f9e1b311176c2b6f3` during the recovery rollout. |
| Stale base and fresh evidence | The [PR #111 receipt](https://github.com/outfitter-dev/forge/pull/111#issuecomment-7491620388) records stale-head refusal, followed by passing [Buildkite #26](https://buildkite.com/outfitter/forge-check/builds/26) at updated head `5784c5c888928e2cf40ad03920760409cd237708`. This stack was refreshed before admission and its upper was rechecked after landing. |
| Trusted check issuer | The [PR #111 receipt](https://github.com/outfitter-dev/forge/pull/111#issuecomment-7491620388) records a passing Actions check named `Forge gate` from App `15368` failing to satisfy the rule while the real App `6101844` check was missing or failing. The [PR #106 receipt](https://github.com/outfitter-dev/forge/pull/106#issuecomment-7489561651) separately records cancellation and rejection of a human-posted Buildkite-context success in the earlier report-only version. |

The original requirements below remain deferred. The current deployed Worker judges trusted Buildkite status, draft state, holds and queue-candidate validity. GitHub's resolved-thread rule is a separate protection.

| Deferred requirement | Evidence still needed |
| --- | --- |
| Unresolved agent-review finding | Authenticated full-evaluator finding coverage must block until resolution. Historical [manual collection](configured-bot-findings-qualification.md) is partial evidence. |
| First eligible reviewer unavailable, fallback clean | A live full-evaluator receipt must preserve the unavailable attempt and successful acceptable fallback. |
| Every reviewer unavailable | A live full-evaluator receipt must block and report the exhausted ladder. |
| New head after clean review | The full evaluator must require acceptable fresh review evidence for the new subject as well as fresh checks. |
| Thread resolved without a new commit | Authenticated resolution must update the full gate while preserving other unresolved findings. |
| Proposal changes trusted lane | A scoped live qualification must show proposed changes cannot replace trusted orchestration. The [settings-defined Buildkite design](gate-service.md) supplies the current boundary. |

Simultaneous queue groups, general advancing-base behavior and automatic admission remain outside this completed FOR-40 consumer qualification (associated with [FOR-11](https://linear.app/outfitter/issue/FOR-11) and tracked under [FOR-75](https://linear.app/outfitter/issue/FOR-75)). This record contains live observations and links to hosted evidence. Offline tests supporting the implementation retain their separate scope.

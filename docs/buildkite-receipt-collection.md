# Buildkite receipt collection

## Bounded project worker trial

Build `src/buildkite-project-dispatch.ts` as a native executable with the pinned Bun and both compile autoload options disabled. Use a verified Forge source tree on the host, outside the admitted checkout. The project agent's protected hook invokes the executable with one fixed root-owned JSON configuration. Protect the config's ancestors, executable, Buildkite agent, account-transition launcher, runner and tool directory from both proposed code and replacement by a job. The dispatcher checks the config file owner and writable mode. The host establishes the rest of the installation boundary.

The config selects `outfitter-dev/forge`, the exact `head` and `base` admitted for this trial, the project queue UUID and key, pipeline and organization UUIDs and slugs, the project checkout and private capture root, and the absolute `agent`, `launcher`, `runner` and `toolBin` paths. The launcher drops to `forge-exec` before passing the fixed runner its arguments with an empty inherited environment. The capture root belongs to the host-side account, separate from the project worktree and inaccessible to the project process. Provision the clean full checkout and toolchain before the run.

The dispatcher uses the job-scoped Buildkite agent token to request a short-lived project-audience OIDC token. A signed self-hosted `forge-check` job in the configured queue and pipeline must originate from a webhook and match the exact pinned head. Job environment fields cannot supply the repository, base, checkout, commands or artifact destination. Only a completed protected capture reaches `buildkite-agent artifact upload`, with a fixed `receipt.json` path from that job's private capture directory. A stored failed check uploads its receipt and retains its nonzero exit. Capture refusal or upload failure leaves the job non-passing. The protected metadata remains on the project worker for the separate trusted-lane handoff.

The project invocation does not establish PR freshness or a passing gate. The trusted lane still correlates the real Buildkite build and project job with its own admission, verifies the artifact and protected metadata, and re-reads the exact PR before evaluating status eligibility.

`collectBuildkiteReceipt` is the trusted lane's read operation for an admitted project check. It reads a Buildkite build, chooses one current `forge-check` job, retrieves that job's receipt artifact and calls `qualifyBuildkiteGateReceipt`. The caller receives structured collection diagnostics and, when qualified, the exact bytes for the existing gate receipt input.

The caller supplies authenticated admission, the organization and pipeline slugs, build number, exact artifact path, independently protected capture, trusted execution expectations and a Buildkite read token. Admission must already bind the organization UUID, pipeline UUID, build UUID, job UUID, queue UUID, repository, PR, head and base. The REST route selects the organization by slug, while the returned build establishes the remaining build identity. The read operation does not independently verify an organization UUID or infer the PR base from Buildkite. The host authenticates admission and rereads GitHub's current PR before evaluating its gate.

The [Buildkite build API](https://buildkite.com/docs/apis/rest-api/builds) returns the latest job for each step by default. Collection uses that response and requires exactly one matching step with the admitted job ID and queue. Retried, parallel, matrix, unknown or duplicate attempts are refused. The selected job must have passed with exit zero and no soft failure. After downloading the receipt, collection rereads the build and requires the same selected job outcome. A retry during transfer therefore cannot supply an old success. An attempt or PR can still change after that final read, so publication must perform its own freshness check.

The [artifact API](https://buildkite.com/docs/apis/rest-api/artifacts) is read under that exact job. Collection follows the API’s next-page relation within a ten-page bound, requiring exactly one artifact at the configured path. It derives each page URL locally instead of following the header’s target. A full final tenth page is complete when the response has no next-page relation. A next-page relation at the bound refuses collection. The artifact must be finished and report a size from one byte through 64 KiB. Collection derives its download API URL from the selected identities, ignoring artifact URL fields. It obtains the API redirect with the read token, then fetches storage with no API authorization header. The operator must configure exact HTTPS storage origins accepted for this installation. An unknown origin or another redirect refuses collection. The download is bounded while reading and must match the declared size.

Artifact metadata supplies no receipt authority. The expected SHA-256 and runner exit code come from the protected launcher capture supplied separately by the host. The existing verifier checks those against the downloaded bytes and the independent execution expectations. Collection can succeed while qualification withholds the receipt, for example when a capture digest differs or execution expectations are unavailable. Only a non-null returned `receipt` may enter a protected file passed to `forge gate --receipt`, with the admitted `--expected-head` and `--expected-base`.

The project and trusted workers run on separate hosts. Their operator must choose and qualify how the protected capture reaches the trusted collector. A project-uploaded capture artifact cannot establish its own expected digest. The host also controls read-token delivery, artifact storage origins, protected temporary files and ledger custody. This operation supplies no upload, cross-host capture authentication, status publication or worker installation.

Run the transport and selection regression cases from a bootstrapped checkout:

```sh
bun test tests/collect-buildkite-receipt.test.ts
```

The transport cases are offline. They prove request bindings, bounded reads, credential handling and rejection behavior against recorded API shapes. Actual Buildkite responses, storage destinations and permissions still need qualification on the configured installation.

## Protected gate handoff

`collectBuildkiteGateReceipt` connects the protected capture reader, authenticated collector and gate file input. The trusted host supplies the admitted job identity, execution expectations, API selectors, approved storage origins, `captureRoot` and `outputRoot`. Both roots must be absolute. They may resolve to the same protected directory; capture records and published gate receipts use distinct paths. The output root must already exist, owned by the collector account with mode 0700. The capture reader enforces its documented record permissions. These checks depend on the host keeping both roots outside proposal access and job cleanup.

The operation reads `captureRoot/<job-id>/capture.json` through `readBuildkiteProjectCapture`. A missing capture stops before network collection. A qualified download is published once to `outputRoot/<job-id>.receipt.json`, with a mode 0600 file. Only `status: "ready"` supplies a receipt path. Failed collection or verification supplies a fixed withholding reason. A duplicate or interrupted output file is refused, so a previously returned path cannot silently change on a later invocation. Reconcile an interrupted file under host ownership or admit a new job attempt before trying again.

The CLI in `src/buildkite-receipt-collection-cli.ts` takes one absolute operator-selected JSON file. That protected file contains the same `admission`, `expectation`, `organizationSlug`, `pipelineSlug`, `buildNumber`, `artifactPath` and `artifactOrigins` inputs as the collector, plus the two roots. It contains no `capture` field or API credential. The CLI reads the token only from `FORGE_BUILDKITE_READ_TOKEN`, uses its installed fetch transport, and refuses verbose-fetch configuration. Exit zero means a ready file was published, exit one means evidence was withheld, and exit two means the invocation or operator file could not be accepted.

Build this CLI from the approved install, with the pinned Bun version and both autoload options disabled, as for the project-capture CLI. The host's credential delivery mechanism then invokes the compiled collector outside proposal workspaces. An illustrative protected gate hook uses its result without reimplementing correlation:

```sh
set -eu
if /opt/forge/bootstrap/forge-buildkite-collect /etc/forge/collect.json > "$collection_result"; then
  receipt=$(jq -er 'select(.status == "ready") | .receiptFile' "$collection_result")
  set -- --receipt "$receipt"
else
  collection_exit=$?
  if [ "$collection_exit" -ne 1 ]; then
    exit "$collection_exit"
  fi
  set --
fi
/opt/forge/releases/APPROVED_COMMIT/bin/forge gate \
  --repository "$admitted_repository" --pull-request "$admitted_pr" \
  --expected-head "$admitted_head" --expected-base "$admitted_base" \
  --policy "$trusted_policy" --state "$trusted_state" --run-id "$admitted_run" \
  "$@" --review-evidence "$qualified_review_evidence"
```

A withheld receipt still reaches the gate with no `--receipt` argument, producing missing verification evidence. Invalid collector invocation stops the hook. The hook's variables, compiled paths, policy, review evidence, result file and credential environment are host-selected protected inputs. The example assumes that installation layout and qualified review evidence exist. Capture delivery between the project and trusted hosts, artifact upload, actual download-origin qualification, PR freshness, worker isolation and live status publication still need host integration and approval. The gate checks the supplied revision pair again against its own GitHub collection.

`tests/buildkite-gate-receipt.test.ts` now exercises the real capture operation and protected reader, retrieves those bytes through the actual collector with controlled HTTP responses, publishes the gate handoff and gives that exact file to the real gate CLI. A changed artifact body is refused against the protected digest, an actual command exit 17 stays nonpassing, and duplicate file publication leaves the earlier bytes intact. The transport fixtures establish operation composition and preserve the explicitly unqualified live boundaries.

## FOR-73 advisory trial

For the bounded Forge trial, an operator uses authenticated Beam control to export the capture as its owning account on the project host and import the exact three fields as the collector account on the trusted host. Both roots must be private and outside proposed workspaces. The capture record never comes from the Buildkite artifact store. Upload only the receipt bytes through the project job. Record both VM identities and the exact project job before transferring the record.

```sh
forge-buildkite-capture-handoff export "$project_capture_root" "$project_job_id"
forge-buildkite-capture-handoff import "$trusted_capture_root" "$project_job_id" \
  "$protected_receipt_sha256" "$protected_runner_exit_code"
```

The import reserves the job directory exclusively and publishes its record by atomic rename. A duplicate or interrupted reservation requires operator reconciliation. The collector selects the current project attempt from the actual Buildkite build and matches the downloaded artifact to the independently imported digest.

After confirming the import and current job, invoke `forge-buildkite-advisory-trial /protected/trial.json` on the trusted host from the approved Forge install. Compile the two trial entry points with the pinned Bun and both autoload options disabled. The trial file must be private and owned by the operator account. It contains:

- `collection` with the protected collector inputs described above and the independently derived execution expectation.
- Absolute paths `operatorRoot`, `policy`, `state`, and optional `reviewEvidence`. Use one owner-only operator root across the single trial and keep it outside the proposed workspace. It holds the exclusive attempt reservation.
- `producerId` for the approved GitHub App's bot actor and a unique `runId`. GitHub's REST status readback identifies the actor. Ruleset-level App integration enforcement is a separate step.

Supply the scoped `FORGE_BUILDKITE_READ_TOKEN` and `FORGE_GITHUB_TOKEN` to the trusted process only. The operator command fixes the repository to `outfitter-dev/forge`, publishes only to `forge/trial/for-73`, and derives the target build link from the protected collector input. It posts pending, collects the verified receipt, runs the existing gate on the admitted head and base, and confirms final status readback. Missing qualified receipt cannot produce a successful trial status. A pending result, failed readback, or ambiguous write requires operator reconciliation without a new publication attempt.

This command handles one trial attempt. The actual project launcher, authenticated host-to-host custody, and supervised status identity still need live proof. Automatic review or hold refresh remains separate from this one-shot operator invocation.

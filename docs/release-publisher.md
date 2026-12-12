# Forge-authorized npm publisher

[FOR-74](https://linear.app/outfitter/issue/FOR-74) lets Forge own an npm release with no staging or approval inside npm. npm trusted publishing only accepts a few CI providers, and Buildkite is not one of them, so the npm write happens in one GitHub workflow that Forge dispatches. This page covers that workflow, the `forge release issue`, `forge release start`, `forge release publish-check`, and `forge release reconcile` commands, the canary package used to qualify it, the qualification record, and the one-time setup. The authorization contract itself is in [One-time release authorization](release-authorization.md).

## The flow

1. Forge builds and tests the package, then `forge release issue` packs it with lifecycle scripts disabled, computes the canonical SHA-512 SRI of the packed tarball, and emits a validated `ReleaseAuthorization`.
2. `forge release start` claims that authorization against Forge's ledger, signs its digest with Forge's ML-DSA-65 release key, and dispatches [`.github/workflows/npm-publish.yml`](../.github/workflows/npm-publish.yml) with four inputs: the authorization as compact JSON, its digest, the signature, and the package directory inside the source repository.
3. The run checks out Forge at its own workflow commit and the source repository at the authorized commit, which must be on that repository's default branch (GitHub also serves a fork's commits through its parent, so the checkout alone does not prove where a commit came from), then packs the package with lifecycle scripts disabled and extracts the `package.json` from the packed tarball.
4. `forge release publish-check` compares the run with the authorization. Any mismatch fails the step and nothing is published.
5. `npm publish` uploads that exact tarball with provenance, using the OIDC token npm issues to the trusted publisher. No npm token is stored anywhere.
6. `forge release reconcile` reads the optional GitHub Actions run and reads the registry back with the [registry observer](npm-evidence.md) to establish the final outcome.

## `forge release issue`

```sh
forge release issue --package-dir <dir> --repository <owner/name> \
  --source-sha <40-hex> --workflow-sha <40-hex> --dispatcher <login> --tag <dist-tag> \
  [--environment <name>] [--workflow-path <path>] [--release-id <id>] [--ttl-seconds <n>]
```

It packs `<dir>` into an isolated temporary directory with `npm pack --ignore-scripts --pack-destination <tempDir> --loglevel=error`, discovers the single `.tgz` tarball written into that directory, extracts `package/package.json` directly from the packed tarball, computes the canonical `sha512-<base64>` SRI over the exact tarball bytes, and deletes the temporary directory when done. Like `forge release publish-check`, it refuses a packed manifest missing a string `name` or `version`, or setting `publishConfig.tag`, `publishConfig.registry`, or a scoped `@scope:registry`. It defaults `--environment` to `npm-forge`, `--workflow-path` to `.github/workflows/npm-publish.yml`, `--ttl-seconds` to `1800`, and `--release-id` to a new UUID, binds both `sourceRepository` and `publisher.repository` to `--repository`, and validates the result with `releaseAuthorizationDigest` and `claimReleaseAuthorization` lifetime bounds without spending any ledger entry.

Because [`.github/workflows/npm-publish.yml`](../.github/workflows/npm-publish.yml) checks out `sourceSha` cleanly and runs `npm pack --ignore-scripts` without running build steps, `forge release issue` requires the package's `npm pack --ignore-scripts` tarball to be reproducible directly from a clean checkout at `sourceSha` with no uncommitted or pre-built artifacts. Packages that publish build-time generated directories such as `dist/` require either a clean-checkout-reproducible pack or a future trusted artifact channel so the workflow's packed tarball SHA-512 matches the authorized `integrity`.

It prints `{ kind: "forge-release-issue", schemaVersion: 1, authorization, digest, packageName, version, integrity }` and exits 0 when the authorization is valid, or 2 for unusable input, invalid manifest, or pack failure. `forge release start` and `forge release reconcile` consume the inner `.authorization` object rather than the wrapper document (for example, extract it with `jq .authorization issue.json > authorization.json`).

## `forge release start`

```sh
FORGE_RELEASE_GITHUB_TOKEN=… forge release start <authorization.json> \
  --state <directory> --signing-key <key.pem> --package-dir <directory> --ref <branch>
```

It checks the package directory and ref, reads the authorization and the ML-DSA-65 private key, then claims the authorization against the ledger at `<state>/release-ledger.json` and records the claim under an exclusive lock (`release-ledger.lock`) in the same step. The state directory must be a real directory owned by the user running Forge that only that user can enter (mode `0700`); Forge creates it that way and refuses any other. Only a recorded claim is signed and dispatched, with one request and no retry. The request asks GitHub for the run's id and URL (`return_run_details`), which the output carries. The token must belong to the dispatcher the authorization names and have Actions write on the publisher repository.

It prints `{ claim, dispatch }` and exits 0 when GitHub accepted the dispatch, 1 when the claim or the dispatch was refused, nothing was sent (`not-sent`), or the outcome is unknown, and 2 for unusable input, including a ledger that is busy, unreadable or malformed. Nothing that exits 2 spends the authorization, and once a claim is recorded the command always prints the document rather than failing.

A recorded claim is spent whatever happens next. If the dispatch is refused or its outcome is unknown, do not run the command again: it is refused as `replayed`, and a second run with the same digest would pass the workflow's check. Reconcile by reading the workflow runs and the registry, then issue a new authorization with a new release id if nothing was published. The ledger is the complete history and is never edited by hand; of several claims racing for the lock, one gets `claim` and the others get `ledger-busy` or `replayed`. The lock file names its holder, and Forge removes it only while it still does. A lock left by a stopped process makes every later claim fail closed with `ledger-busy` until a person removes it after checking nothing is running. The ledger write is synced to disk before the dispatch, so a machine crash after a claim keeps it. If only the final directory sync fails, the claim still stands and the command goes on. The ledger holds at most 10,000 entries; at that size a new claim fails with `ledger-full` (exit 2) and a new state directory is needed. The `--ref` must be a valid Git branch name, checked before the claim so a typo never spends an authorization.

## `forge release publish-check`

```sh
forge release publish-check <authorization.json> --digest <sha256-…> \
  --signature <ml-dsa-65-…> --public-key <key.pem> \
  --tarball <file.tgz> --manifest <package.json> --source-sha <commit>
```

It builds a `PublishDispatchObservation` from the run: `GITHUB_REPOSITORY`, the workflow path from `GITHUB_WORKFLOW_REF`, `GITHUB_WORKFLOW_SHA`, `GITHUB_TRIGGERING_ACTOR`, the repository the source checkout fetched from (`FORGE_SOURCE_REPOSITORY`), the commit it checked out, the name and version in the packed tarball's own `package.json`, and the SHA-512 of that tarball. Two values are not observed: the dist-tag comes from the authorization, because the run publishes with that same tag, and `FORGE_PUBLISH_ENVIRONMENT` is a constant in the workflow file that repeats the job's `environment:`. A manifest whose `publishConfig` sets `tag`, `registry` or a scoped `@scope:registry` is unusable input (exit 2), since any of them could send the release somewhere the authorization did not name. Two rules sit on top of the evaluator. The digest must carry a valid signature from the public key committed at `release/forge-release-signing.pub`, read from the Forge checkout at the workflow's own commit (`signature-invalid` otherwise). And the source repository must be the publisher's own repository (`source-mismatch` otherwise), for the reason under [One repository per publisher](#one-repository-per-publisher). It prints the decision as JSON and exits 0 for `publish`, 1 for `refuse` and 2 for unusable input. The workflow runs every step with `shell: bash`, which sets `pipefail`, so a nonzero exit fails the step even though the output is piped through `tee`. The workflow keeps that JSON as the `publish-check` artifact.

## `forge release reconcile`

```sh
FORGE_RELEASE_GITHUB_TOKEN=… forge release reconcile <authorization.json> \
  [--run-id <number>] [--registry <url>] [--timeout-ms <n>] [--max-attempts <n>] [--no-wait]
```

It validates `<authorization.json>` with `authorizedPublication` and `releaseAuthorizationDigest`. When `--run-id` is given, it reads `GET /repos/<publisher.repository>/actions/runs/<runId>` using `FORGE_RELEASE_GITHUB_TOKEN`, polling boundedly until `status` is `completed` unless `--no-wait` is set, and records only sanitized `{ runId, status, conclusion, htmlUrl }` fields (plus a sanitized `error` code if GitHub could not be read). It then runs `observeNpmPublications` against `--registry` (default `https://registry.npmjs.org`; HTTPS is required except for explicit loopback URLs in local tests) with a cache-busting query parameter, `Cache-Control: no-cache`, and `provenancePredicateType: "https://slsa.dev/provenance/v1"`. Without `--run-id`, no GitHub token is needed and only the registry is observed.

Reconciliation is deterministic and treats verified registry evidence as the source of truth for publication:

- `published` (exit 0): `observeNpmPublications` proved `complete: true` (exact package name, version, canonical SHA-512 integrity, dist-tag, and SLSA v1 provenance predicate), even if the GitHub Actions run finished with `conclusion: "failure"` (for example, a duplicate callback or lost response that hit npm's occupied-version `E403`).
- `pending` (exit 1): the registry is still incomplete and no conflict or failure has occurred (for example, the Actions run is still in progress, the run succeeded while propagation is still in flight, or `--run-id` was omitted).
- `blocked` (exit 1): the registry reported `conflict`, `invalid`, or `unavailable`, or the GitHub Actions run could not be read while the registry remained incomplete.
- `failed` (exit 1): the Actions run completed without success and the registry stayed incomplete or absent.
- Exit 2: unusable arguments, missing `FORGE_RELEASE_GITHUB_TOKEN` when `--run-id` is passed, invalid `--registry`, or unreadable or invalid authorization JSON.

## Replay a release dependency

The [FOR-78](https://linear.app/outfitter/issue/FOR-78) offline exercise covers one edge. Release X in one repository requires package Y from another. Each product owns its preflight, release policy and publisher. Save both authorizations, their independently approved digests and the registry in the trusted release plan before either pipeline starts. A callback may request a recheck. Never take the pins, registry or credentials from it.

```ts
const result = await checkReleaseDependency(
  {
    edge: { dependentDigest, prerequisiteDigest, registry },
    dependent: xAuthorization,
    prerequisite: yAuthorization,
  },
  io
);
```

Import `checkReleaseDependency` from [Forge](../src/index.ts) and supply trusted `ReleaseReconcileIO`. The operation checks the two digests, distinct repositories, release IDs and packages, and each publisher's repository. It observes Y once through [reconciliation](#forge-release-reconcile) without a GitHub token. A run ID alone cannot bind a workflow conclusion to a release. Keep run diagnostics with the product that dispatched that workflow.

Only `satisfied` lets X proceed to its own policy and one-time claim. This requires a fresh registry match for Y's name, version, integrity, tag and SLSA v1 provenance reference. The [registry check](npm-evidence.md) verifies the reference only. Keep the result alongside the plan and run links for diagnosis. Recheck Y after a lost notification, cancellation, restart or X failure, even if an earlier result was satisfactory. An expired authorization can still identify a published artifact. It cannot be spent again.

For `pending`, check propagation and have Y's owner investigate any failed or canceled work. For `blocked`, inspect the input diagnostic or the prerequisite receipt before recovery. Only X waits. Never dispatch Y from this check. If X spent its claim, reconcile X before retrying with a new authorization and an updated dependent digest.

### Rehearse with packed candidates

The [qualification command](../qualification/release-dependency.ts) is specific to the published Forge canary at [a4ff946](https://github.com/outfitter-dev/forge/commit/a4ff9462adbd9e7bcfab92f9bc9a534f2be84165) and a private fixture created in a separate temporary Git repository. The command pins both digests independently of the transferred files. The two unsigned fixture authorizations use a historical clock and a dry-run identity. They identify artifacts for replay only. The command has no signing, dispatch, claim-ledger or publication step.

Run from a trusted checkout with the pinned Bun, Git, Node and npm available. The offline tests use a fake registry. The packing and import case requires npm and Node. The local exercise below uses a fresh public npm read for the already published Y. It needs no token. Run it in new directories for every attempt so an old receipt cannot be mistaken for a new result.

```sh
bun test tests/release-dependency.test.ts tests/release-dependency-rehearsal.test.ts
script="$PWD/qualification/release-dependency.ts"
work="$(mktemp -d)"
mkdir "$work/y" "$work/x"
(cd "$work/y" && env -i PATH="$PATH" bun --no-env-file "$script" y)
cp "$work/y/y.json" "$work/y/y.tgz" "$work/x/"
(cd "$work/x" && env -i PATH="$PATH" bun --no-env-file "$script" x)
cat "$work/x/edge.json"
```

Y repacks the canary offline with lifecycle scripts disabled. X verifies Y's bytes, builds and verifies its own tarball, installs both offline with scripts disabled and checks the consumer import. Only a successful replay with fresh npm evidence exits zero for X. `edge.json` retains X's identity, both pins, the imported value and the dependency result. A failure before evaluation can leave no receipt. Retain the run failure and start with a fresh directory. Keep `y.json` and `y.tgz` together for retries.

Git file modes, manifest bytes, the synthetic commit and npm packaging affect these pins. The reference exercise uses npm 11.20.0 and Node 26.12.1. Investigate a mismatch before changing a pin. A successful dry run cannot authorize a live publication. The [two-pipeline rehearsal](release-dependency-buildkite.md) covers the hosted trigger, artifact handoff and recovery drills.

## What protects the publish

Anyone who can dispatch the workflow can write an authorization and compute its digest, so the authorization alone proves nothing about Forge. The signature does: only Forge holds the private key, and the public key can only change through a commit on the default branch. The triggering-actor check is a second line: the dispatcher it compares against is part of the signed authorization, so only the login Forge named can start a run that passes.

The publish check runs inside the workflow, so it only binds a workflow that has not been edited. The controls that hold against an edited workflow are:

- the npm trusted publisher, which names this repository, this workflow file and the `npm-forge` environment;
- the `npm-forge` environment's protection rules: deployments only from the default branch, and administrators may not bypass them;
- Forge's registry readback, which reports any version it did not authorize.

## One repository per publisher

npm provenance names the repository that ran the workflow, and npm refuses a package whose `repository` field names a different one ([npm: generating provenance statements](https://docs.npmjs.com/generating-provenance-statements)). So this workflow publishes only packages whose source is `outfitter-dev/forge`, and the check refuses any other source rather than letting npm reject it after the authorization is spent. A product repository such as Parks needs its own copy of the publisher workflow, with its own trusted publisher and environment, still dispatched and checked by Forge. [FOR-70](https://linear.app/outfitter/issue/FOR-70) settles whether that copy is a thin caller of a shared reusable workflow or a vendored file; npm's handling of reusable workflows has to be verified first.

## Canary package

[`canary/`](../canary) holds `@outfitter/forge-publish-canary`, a package with no content beyond one export. It exists only to qualify this path; nothing depends on it.

## One-time setup

These steps change npm and GitHub settings. Each needs approval, and the npm steps need Matt's own sign-in.

1. **First publish (npm, by hand).** npm cannot attach a trusted publisher to a package that does not exist yet. From `canary/`, run `npm publish --access public` once while signed in to npm with publish rights on `@outfitter`.
2. **Trusted publisher (npm).** On the package's settings page, add a GitHub Actions trusted publisher: organization `outfitter-dev`, repository `forge`, workflow `npm-publish.yml`, environment `npm-forge`. Then set publishing access to require two-factor authentication and disallow tokens, so only the trusted publisher can publish.
3. **Environment (GitHub).** Create the `npm-forge` environment on `outfitter-dev/forge` with deployment branches limited to the default branch and administrator bypass turned off.
4. **Release key (Forge).** Generate an ML-DSA-65 key pair on the operator's Mac and keep the private key only in Google Secret Manager as `forge--release-signing-key`, read through fnox as `FORGE_RELEASE_SIGNING_KEY` (see Camp's `docs/secrets.md`). Commit the public key as `release/forge-release-signing.pub` (SPKI PEM). Until that file exists, every publish check fails as unusable input. Rotating the key is the same commit with a new file.

   The key is generated in memory and piped straight into Secret Manager, so it never touches disk:

   ```sh
   bun -e 'const { generateKeyPairSync } = require("node:crypto"); process.stdout.write(generateKeyPairSync("ml-dsa-65").privateKey.export({ type: "pkcs8", format: "pem" }))' \
     | gcloud secrets create forge--release-signing-key --project outfitter-secrets-prod \
         --data-file=- --labels=owner=outfitter,app=forge,env=prod,source=generated
   fnox get FORGE_RELEASE_SIGNING_KEY \
     | bun -e 'const { createPublicKey } = require("node:crypto"); process.stdout.write(createPublicKey(await Bun.stdin.text()).export({ type: "spki", format: "pem" }))' \
     > release/forge-release-signing.pub
   ```

   Start a release with `--signing-key <(fnox get FORGE_RELEASE_SIGNING_KEY)`.

## Why ML-DSA-65

The signature is post-quantum: ML-DSA-65 is the FIPS 204 lattice signature at NIST security category 3. Classical elliptic-curve and RSA keys are refused on both sides. A signature is 3309 bytes and is sent as `ml-dsa-65-<base64>`, 4412 characters with no padding. Signing and verifying need Bun, whose `node:crypto` supports ML-DSA; Node 22 does not, which is why both the start command and the publisher workflow run Forge under Bun.

This covers only Forge's own link. npm's trusted-publisher exchange, GitHub's OIDC token and Sigstore provenance still use classical signatures that Forge does not control.

Each later package from this repository needs its own first publish and step 2.

## Rollback

- Remove the trusted publisher from the package on npm. The workflow can no longer publish, whatever it says.
- Do not delete the `npm-forge` environment while a trusted publisher still names it: GitHub recreates a missing environment, without protection rules, the next time a job names it. To stop runs, restrict its deployment branches to a branch that does not exist; delete it only after removing the trusted publisher.
- Remove `release/forge-release-signing.pub`. Every publish check then fails.
- Deprecate the canary versions with `npm deprecate` (needs Matt's approval). Unpublishing may also be possible, subject to npm's unpublish policy (time since publish, dependents, downloads and owners).
- Revert the workflow file. Without it, no run can match the trusted publisher.

## Live qualification and remaining production grant

On December 10, 2026, Forge qualified the end-to-end publisher path live against `@outfitter/forge-publish-canary@0.0.2` on `outfitter-dev/forge`, verifying both the happy path and the negative-case drills:

- **Authorized release:** issued, claimed, signed with the ML-DSA-65 key in Google Secret Manager, dispatched to `npm-publish.yml` in the protected `npm-forge` environment, published to npm via OIDC trusted publishing without any stored npm token, and read back with matching canonical SHA-512 integrity, `latest` dist-tag, and SLSA v1 provenance.
- **Negative-case drills:** verified fail-closed refusal on a tampered authorization/digest, an expired authorization, and a replayed authorization against the ledger, plus registry-first reconciliation for duplicate callbacks and lost publish responses where npm rejects a repeat write with `E403` while the registry already holds the verified artifact.

One production grant remains before wider product adoption: issuing a dedicated Forge release GitHub App installation token (with Actions write only on authorized publisher repositories) as the production `publisher.dispatcher`, replacing the operator dispatcher identity used during the canary qualification. Product-repo workflow fan-out remains tracked separately in [FOR-70](https://linear.app/outfitter/issue/FOR-70).

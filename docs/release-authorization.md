# One-time release authorization

[FOR-74](https://linear.app/outfitter/issue/FOR-74) needs Forge to own an npm release without anyone approving it inside npm. npm trusted publishing accepts GitHub-hosted Actions runners but not Buildkite, so the npm write happens in one GitHub workflow. Forge decides what may ship, dispatches that workflow, and reads the registry back. This slice adds the authorization that binds those three steps together. It is pure and offline: no dispatch, publish, ledger store or credentials are included.

## What an authorization binds

`ReleaseAuthorization` names one release and nothing more:

| Field | Meaning |
| --- | --- |
| `releaseId` | Forge's identifier for this release. One authorization per id, ever. |
| `sourceRepository`, `sourceSha` | Product repository and exact 40-hex commit the tarball was built from. |
| `publisher.repository`, `workflowPath`, `workflowSha` | The GitHub workflow allowed to publish, pinned to an exact commit. |
| `publisher.environment` | The environment the npm trusted publisher is bound to. |
| `publisher.dispatcher` | The only GitHub login allowed to start the run, normally Forge's App bot. |
| `packageName`, `version`, `tag` | What npm receives and which dist-tag moves. Build metadata is refused because npm drops it, and a prerelease may not move `latest`. |
| `integrity` | Canonical SHA-512 SRI of the tarball Forge already tested. The base64 must round-trip, as the registry observer requires. |
| `expiresAt` | Whole-second UTC instant after which it is unusable. |

`releaseAuthorizationDigest` returns the SHA-256 of the authorization with recursively sorted keys, or `null` if any field is malformed or unknown. Every function first takes one JSON snapshot of its input and validates and uses only that copy, so a getter, proxy or non-enumerable property cannot show validation one value and the digest another. Any change to any field produces a different digest.

Forge sends the digest to the publisher run as its own dispatch input, separate from the fields. The run cannot see Forge's ledger. The digest and the triggering actor are its only link to Forge's claim, so a run that recomputes the digest from the same fields it checks proves nothing.

## Three checks

1. **Claim (Forge, before dispatch).** `claimReleaseAuthorization(authorization, consumed, now)` refuses an invalid authorization, clock or ledger, a digest already spent (`replayed`), a new authorization for a spent `releaseId` (`release-id-reused`), an expired one, and one that stays valid for more than a day (`lifetime-too-long`). A ledger with duplicate digests or release ids, or more than 10,000 entries, is refused as `invalid-ledger`; archive spent entries before the ledger reaches that size. On `claim` it returns the ledger entry. The caller must record that entry with a compare-and-set write before dispatching, so two racing claims cannot both win. The store is not part of this slice.
2. **Publisher run (GitHub workflow, before `npm publish`).** `evaluatePublishDispatch(authorization, observation)` compares the authorization with what the run observed about itself: the digest Forge dispatched, its repository, workflow path and commit, environment, triggering actor, the repository and commit it checked out, package identity, the SHA-512 of the tarball it is about to publish, and the time. Every mismatch is reported by reason. Only `publish` with no reasons allows the write.
3. **Readback (Forge, after the run).** `authorizedPublication(authorization)` gives the expected `NpmPublication` for the existing [registry observer](npm-evidence.md). A lost publish response, a duplicate callback or a rerun reconciles by reading the registry. Nothing in this flow publishes twice: Forge has already spent the authorization, and npm refuses to overwrite a published version.

## Limits

This is a contract, not a qualified release path. The observation is only as trustworthy as the workflow that reports it, which is why the workflow and its commit are bound and why Forge verifies the registry independently afterward. The dispatcher check depends on GitHub reporting the triggering actor; it does not stop someone with repository write access from editing the workflow, which is why the workflow commit is pinned and the trusted publisher is bound to one environment.

Still to do under FOR-74: the publisher workflow, Forge's dispatch and ledger store, a disposable canary package with its trusted publisher, and live runs covering a changed, stale and replayed authorization, a duplicate callback and a lost publish response. Run `bun install --frozen-lockfile` and `bun run check`.

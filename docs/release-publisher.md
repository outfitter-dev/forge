# Forge-authorized npm publisher

[FOR-74](https://linear.app/outfitter/issue/FOR-74) lets Forge own an npm release with no staging or approval inside npm. npm trusted publishing only accepts a few CI providers, and Buildkite is not one of them, so the npm write happens in one GitHub workflow that Forge dispatches. This page covers that workflow, the `forge release publish-check` command it runs, the canary package used to qualify it, and the one-time setup. The authorization contract itself is in [One-time release authorization](release-authorization.md).

## The flow

1. Forge builds and tests the tarball, then issues a `ReleaseAuthorization` and claims it against its ledger.
2. Forge dispatches [`.github/workflows/npm-publish.yml`](../.github/workflows/npm-publish.yml) with three inputs: the authorization as compact JSON, its digest, and the package directory inside the source repository.
3. The run checks out Forge at its own workflow commit and the source repository at the authorized commit, then packs the package with lifecycle scripts disabled.
4. `forge release publish-check` compares the run with the authorization. Any mismatch fails the step and nothing is published.
5. `npm publish` uploads that exact tarball with provenance, using the OIDC token npm issues to the trusted publisher. No npm token is stored anywhere.
6. Forge reads the registry back with the [registry observer](npm-evidence.md) and records the outcome.

## `forge release publish-check`

```sh
forge release publish-check <authorization.json> --digest <sha256-…> \
  --tarball <file.tgz> --manifest <package.json> --source-sha <commit>
```

It builds a `PublishDispatchObservation` only from what the run observed: `GITHUB_REPOSITORY`, the workflow path from `GITHUB_WORKFLOW_REF`, `GITHUB_WORKFLOW_SHA`, `GITHUB_TRIGGERING_ACTOR`, the `FORGE_PUBLISH_ENVIRONMENT` and `FORGE_SOURCE_REPOSITORY` the workflow sets, the manifest's name and version, the commit it checked out, and the SHA-512 of the tarball it is about to publish. The dist-tag is the one value it takes from the authorization, because the run publishes with that tag. It prints the decision as JSON and exits 0 for `publish`, 1 for `refuse` and 2 for unusable input. The workflow keeps that JSON as the `publish-check` artifact.

## What protects the publish

The publish check runs inside the workflow, so it only binds a workflow that has not been edited. The controls that hold against an edited workflow are:

- the npm trusted publisher, which names this repository, this workflow file and the `npm-forge` environment;
- the `npm-forge` environment's protection rules: deployments only from the default branch, and administrators may not bypass them;
- Forge's registry readback, which reports any version it did not authorize.

## Canary package

[`canary/`](../canary) holds `@outfitter/forge-publish-canary`, a package with no content beyond one export. It exists only to qualify this path; nothing depends on it.

## One-time setup

These steps change npm and GitHub settings. Each needs approval, and the npm steps need Matt's own sign-in.

1. **First publish (npm, by hand).** npm cannot attach a trusted publisher to a package that does not exist yet. From `canary/`, run `npm publish --access public` once while signed in to npm with publish rights on `@outfitter`.
2. **Trusted publisher (npm).** On the package's settings page, add a GitHub Actions trusted publisher: organization `outfitter-dev`, repository `forge`, workflow `npm-publish.yml`, environment `npm-forge`. Then set publishing access to require two-factor authentication and disallow tokens, so only the trusted publisher can publish.
3. **Environment (GitHub).** Create the `npm-forge` environment on `outfitter-dev/forge` with deployment branches limited to the default branch and administrator bypass turned off.

Each later package adds only step 2 and its first publish.

## Rollback

- Remove the trusted publisher from the package on npm. The workflow can no longer publish, whatever it says.
- Delete the `npm-forge` environment, or restrict its deployment branches to none.
- Deprecate the canary versions with `npm deprecate` (needs Matt's approval). Unpublishing is also possible, under npm's unpublish policy, because nothing depends on the canary.
- Revert the workflow file. Without it, no run can match the trusted publisher.

## Still to do under FOR-74

The `forge release` command that issues, claims and dispatches, its ledger store, and the live trial: a good release, then a changed, a stale and a replayed authorization, a duplicate callback and a lost publish response, each with the registry read back.

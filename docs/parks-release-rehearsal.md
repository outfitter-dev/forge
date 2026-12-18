# Parks automatic release rehearsal

This is the read-only rehearsal for [FOR-139](https://linear.app/outfitter/issue/FOR-139). It replays the [design draft for automatic releases](https://linear.app/outfitter/document/design-draft-for-automatic-releases-through-forge-starting-with-parks-de088f2c9e11) against the real Parks history around [parks#154](https://github.com/outfitter-dev/parks/pull/154), the 0.17.0 version PR. Each decision names one next action and its owner. Nothing here signs, enqueues, merges, dispatches, publishes or changes a permission or required check. The Changesets writer and the Parks merge queue stay as they are.

The trial lives in [`qualification/parks-release/`](../qualification/parks-release/). The proposed policy is local to this trial and is not adopted anywhere. In particular, `grant: false` records that no standing grant for automatic delivery exists.

## Run it

Fetch `bun.lock` at the version PR's base and head, then pass both with the Forge commit you are running:

```sh
gh api "repos/outfitter-dev/parks/contents/bun.lock?ref=1563335d8272d52ee36911dbe6f7d25688dfcef2" -H "Accept: application/vnd.github.raw" > base.lock
gh api "repos/outfitter-dev/parks/contents/bun.lock?ref=f4246b7631ccf34ac06428d5dbe6e31d32bffcc6" -H "Accept: application/vnd.github.raw" > head.lock
bun qualification/parks-release/rehearse.ts base.lock head.lock "$(git rev-parse HEAD)"
```

The offline tests in `tests/parks-release-rehearsal.test.ts` replay the recorded cases and every scenario below without network access.

## Recorded evidence

Collected read-only on December 18, 2026.

| Fact | Value | Source |
| --- | --- | --- |
| Prior verified npm release | 0.16.0, published 2026-12-15 13:31:53 UTC from [b38de73](https://github.com/outfitter-dev/parks/commit/b38de73edcc0b4c44332726e2c030b053fc88889) | [publish run 49551399680](https://github.com/outfitter-dev/parks/actions/runs/49551399680), npm `time` and `dist.integrity` |
| Source PRs since 0.16.0 | 13: [#144](https://github.com/outfitter-dev/parks/pull/144), [#153](https://github.com/outfitter-dev/parks/pull/153), [#139](https://github.com/outfitter-dev/parks/pull/139), [#145](https://github.com/outfitter-dev/parks/pull/145), [#152](https://github.com/outfitter-dev/parks/pull/152), [#151](https://github.com/outfitter-dev/parks/pull/151), [#140](https://github.com/outfitter-dev/parks/pull/140), [#141](https://github.com/outfitter-dev/parks/pull/141), [#142](https://github.com/outfitter-dev/parks/pull/142), [#143](https://github.com/outfitter-dev/parks/pull/143), [#147](https://github.com/outfitter-dev/parks/pull/147), [#148](https://github.com/outfitter-dev/parks/pull/148), [#150](https://github.com/outfitter-dev/parks/pull/150) | [compare b38de73...1563335](https://github.com/outfitter-dev/parks/compare/b38de73edcc0b4c44332726e2c030b053fc88889...1563335d8272d52ee36911dbe6f7d25688dfcef2) |
| Changesets | Seven: three minor, four patch. Every PR that touched a shipped input (`packages/parks/`, `docs/ui.md`, `docs/authoring.md`, `THIRD_PARTY_NOTICES.md`) carried one. The six without one changed only CI, scripts, the showcase, the registry or repo docs. | PR file lists |
| Generated head | [f4246b7](https://github.com/outfitter-dev/parks/commit/f4246b7631ccf34ac06428d5dbe6e31d32bffcc6), one signed commit by `outfitter-dev[bot]`, base [1563335](https://github.com/outfitter-dev/parks/commit/1563335d8272d52ee36911dbe6f7d25688dfcef2) | [parks#154](https://github.com/outfitter-dev/parks/pull/154) |
| Merged commit | [f5c14c1](https://github.com/outfitter-dev/parks/commit/f5c14c1ce6b0a8fd73f8cdfadc5e63f4d12b54f2), queued 18:48:31, merged 18:52:46 UTC on December 15 | PR timeline |
| CI on exact commits | Passed on the head ([49618677781](https://github.com/outfitter-dev/parks/actions/runs/49618677781)), the merge group ([49619461614](https://github.com/outfitter-dev/parks/actions/runs/49619461614)) and main ([49620278313](https://github.com/outfitter-dev/parks/actions/runs/49620278313)) | Actions |
| Packed consumer check | `check:consumer` passed in CI and in the [release run](https://github.com/outfitter-dev/parks/actions/runs/49620278047). Neither records the digest of the archive it tested. | Job steps |
| GitHub release | `@outfitter/parks@0.17.0` published 18:53:38 UTC, tag at f5c14c1 | Releases API |
| npm | 0.17.0 is still absent; latest is 0.16.0 | `npm view` |
| 0.16.0 authorization | The integrity Forge signed for 0.16.0 matches npm's `dist.integrity`, read from two sources | `AUTHORIZATION` in the [pack](https://github.com/outfitter-dev/parks/actions/runs/49551399680/job/152566393678) and [publish](https://github.com/outfitter-dev/parks/actions/runs/49551399680/job/152566609615) job logs; npm |
| Main today | [5b73328](https://github.com/outfitter-dev/parks/commit/5b73328be983384f53470144f2271ce9ba1ecc7b) ([parks#155](https://github.com/outfitter-dev/parks/pull/155)), which changed only `release.yml` and `version-pr.yml`. CI passed ([49625879029](https://github.com/outfitter-dev/parks/actions/runs/49625879029), [49626538784](https://github.com/outfitter-dev/parks/actions/runs/49626538784)). | Actions |
| Policy revision | The proposed `parksTrialPolicy` in this commit's `evidence.ts`; Forge's generated-diff contract at the running commit | This file |

Forge's generated-diff contract objects only to `M bun.lock`. The product-owned comparison in `lockfile.ts` finds the real base and head lockfiles differ only in the `packages/parks` workspace version, 0.16.0 to 0.17.0.

## Decisions

| Case | Stage | Outcome | Owner | Next action |
| --- | --- | --- | --- | --- |
| 0.17.0 when cut (head f4246b7, main 1563335) | admit | advance | Forge | Let the existing Parks queue workflow enqueue this exact head. |
| 0.17.0 after merge (main f5c14c1) | qualify | repair | Parks engineering | Record the digest of the archive the consumer check tested, then evaluate again. |
| 0.17.0 today (main 5b73328) | qualify | repair | Parks engineering | Same repair. |
| 0.16.0 after its publish | deliver | done | Forge | Nothing to write: the registry already holds the tested bytes. |

The historical outcomes differ from these decisions in two places. Parks queued and merged the 0.17.0 PR, which the rehearsal agrees with. Parks then created the GitHub release and stopped, waiting for a person to start the Forge publish. The rehearsal stops one step earlier, at the missing tested-archive digest, and names an engineering owner instead of waiting on a person.

With that repair in place, the tests show what follows:

- At f5c14c1, the only remaining stop is the missing standing grant, owned by the release owner. With a grant, Forge would sign once, dispatch once and reserve the `@outfitter/parks#latest` line.
- Today, main has moved to 5b73328. The release machinery changed and was requalified by CI, and package inputs did not change. The publisher must dispatch at the tip, so npm provenance would name 5b73328 while the tag names f5c14c1. That tradeoff goes to the release owner: accept it, or change the publisher to dispatch at the tag. A matching tarball alone does not settle it.

## Replayed scenarios

Each is an offline test over the same evaluator.

- **Lockfile.** A version-only edit to the Parks workspace passes. A dependency change, or a version moved in another workspace, stops for Parks engineering. An unknown `lockfileVersion` or unparseable text is a repair owned by Parks engineering; corrected evidence on a new event earns a fresh decision. No result becomes a manual approval.
- **Late CI.** Missing CI waits on Forge; a later passing result advances.
- **Consumer check.** A missing packed consumer check waits on Forge; a failed one stops for Parks engineering.
- **Stale head.** A version PR whose base is no longer main waits for the Changesets writer; older CI never counts.
- **New hold.** `forge:hold` stops an otherwise eligible candidate until its owner clears it.
- **Incomplete package set.** A partly published set reserves its line, so a later version waits, and is never completed by inference.
- **Duplicate event.** A repeated event changes nothing.
- **Uncertain dispatch.** A dispatch decision records its claim in the ledger first. A later event for a dispatched or uncertain attempt reconciles by reading the original run and the registry; it never dispatches again.
- **Registry readback.** Matching bytes end the release with no write, even with a grant, and clear the line. Different bytes stop. An unavailable read waits; it is not absence.
- **One pending release.** A second release waits while another holds the package and channel.
- **Authority.** A major release goes to the release owner. A source change to a shipped input without a changeset is a repair.

## Publisher contract and what a rollout needs

The Parks [publisher](https://github.com/outfitter-dev/parks/blob/5b73328be983384f53470144f2271ce9ba1ecc7b/.github/workflows/npm-forge-publish.yml) still pins Forge [84a5b1f](https://github.com/outfitter-dev/forge/commit/84a5b1ff62d591ac20162010f0af190b95e63651) from December 4, now 75 commits behind main. The only changes since then to `run-release-publish-check.ts` and the authorization validation are input-validation refactors ([FOR-98](https://linear.app/outfitter/issue/FOR-98)); the publish-check contract is unchanged. The publisher still requires the authorized commit to be the dispatched commit on the default branch, packs without an OIDC token, and publishes the exact tarball whose integrity Forge signed.

Before any live rollout:

1. **Tested-archive digest.** Parks CI should record the integrity of the archive `check:consumer` tested, so Forge can bind the authorization to it. This is the first blocker in every recorded case.
2. **Standing grant.** The release owner grants automatic delivery for `@outfitter/parks` on `latest`, with scope, expiry and an off switch.
3. **Moved main.** Decide between provenance naming the tip and dispatching at the tag. The `npm-forge` environment currently accepts only `main`.
4. **Unattended runner.** Signing, the claim ledger and dispatch still run on a person's machine. The trial's ledger is in memory.
5. **Lockfile check owner.** Parks' [`version-pr.yml`](https://github.com/outfitter-dev/parks/blob/5b73328be983384f53470144f2271ce9ba1ecc7b/.github/workflows/version-pr.yml) accepts any changed `"version"` line in `bun.lock`, including one in another workspace. The structural comparison here scopes it to `packages/parks`. Parks should own one implementation.
6. **Hosted proof.** A hosted observer run on a real next candidate, measuring time from eligibility to dispatch, recovered evidence gaps, unnecessary human requests and duplicate attempts. Stop it by disabling the observer.

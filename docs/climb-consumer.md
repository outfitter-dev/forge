# Climb member worktree qualification

Forge's qualification command invokes Climb's `createMemberWorktree` function in the Bun process and compares the results with the Climb CLI. It uses disposable local Git repositories and the installed `jj`. Every member fixture has an explicit catalog identity and configured primary checkout. The fixture has staged home edits, unsaved primary files and a dirty sibling worktree.

Run the proof with a trusted Climb source checkout at a complete immutable commit. Bootstrap both checkouts using their pinned toolchains first. The qualification refuses a different origin, revision, dirty source or index flags that can hide edits.

```sh
bun run qualify:climb /absolute/path/to/climb <full-climb-commit>
```

The command imports Climb's worktree library from that verified source. It checks successful creation, matching CLI creation output, and refusal for missing or relative primary configuration, wrong origin, occupied destination, a trunk name and an unknown base branch. Each case checks preservation of the home index, primary trunk and local files, and sibling edits. Created worktrees inherit the primary Git repository. Dependency installation remains a separate step.

FOR-69 uses Climb commit `b5f7a4baa26a6cf5f9278ad1617e849e190ca14e`, merged by [Climb PR #104](https://github.com/outfitter-dev/climb/pull/104), with Bun `1.4.4` and jj `0.47.1`. Reproduce it from a clean Forge checkout by passing that full commit to the command above. The source guard also ignores Git replacement objects and checks that the source remains clean at the same revision when the cases finish.

The emitted JSON records the exact Climb commit and each case's result. Keep that output with the acceptance record. Regular Forge checks exercise the source-verification guard without acquiring Climb or requiring credentials. The full proof is an explicit qualification command because Climb's source repository is private and the creation operation requires its pinned `jj` runtime.

This qualification establishes the direct library boundary for member creation. A production Forge execution adapter and a distributable private dependency need their own consumer adoption and distribution decisions. [FOR-69](https://linear.app/outfitter/issue/FOR-69) owns this proof.

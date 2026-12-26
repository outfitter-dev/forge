# Onboard a repository to Buildkite

Use this to move a repository's pull request checks from GitHub Actions to Forge's hosted Buildkite runners. It starts with a trial that only reports. Making a Buildkite check required is a separate decision for the repository's owner.

Trails and Skillset are the worked examples ([FOR-77](https://linear.app/outfitter/issue/FOR-77)). Their trials agreed with Actions on every matched commit and ran three to six times faster on a cold run.

## 1. Map what runs today

List the required checks on `main`, every workflow, and what triggers each one. For each job, write down whether it moves, stays on Actions, or is retired, and why. [Actions coverage inventory](actions-coverage-inventory.md) shows the format.

Expect these to stay on Actions at first:

- macOS, Windows and Alpine jobs, because the hosted queue is Linux.
- Fork pull requests, because Buildkite does not build forks and the gate refuses them.
- npm publishing, because npm trusted publishing does not accept Buildkite.
- Any job that writes to the repository. A trial must never push commits.

## 2. Write the steps

Each step calls the repository's own command. Keep the task graph in the repository.

- Install the Bun version from `.bun-version`, then `bun install --frozen-lockfile`.
- Run as an unprivileged user. Hosted jobs start as root, and some tests fail or refuse to run as root.
- Put the real Node binary first on `PATH`. A mise shim breaks when a test changes the data directory.
- Redirect input from `/dev/null` and pipe output through `cat`. Buildkite jobs have a terminal, and some tools behave differently when they see one.
- Install what the image lacks, such as GNU `time` or ripgrep.
- Write `$$VAR` for a variable that is read when the job runs. Buildkite replaces `$VAR` and `${VAR}` in pipeline settings before the job starts.
- Set `timeout_in_minutes` on every step.
- When a step splits one of the repository's commands, make it fail if that command changes shape.

Split a test job only when it sets the pace of the build. Compare the number of tests before and after.

## 3. Create the trial pipeline

- Use the `forge-pr` cluster and its `linux-medium` queue. It holds no trusted queues or secrets.
- Build pull requests only, with fork builds off.
- Cancel and skip outdated builds on the same branch.
- Leave GitHub status publishing off until the first full run passes.
- Give drafts the full run. Buildkite does not build a commit again when its draft is marked ready, so a short draft run can be the only one a ready pull request gets.

## 4. Prove it

Use a pull request that will be closed without merging. Compare both systems on the same commit for each case:

| Case | Expected result |
| --- | --- |
| Passing commit | Both pass, with the same number of tests |
| One planted fault for each job | The matching job fails, and only for that fault |
| New push during a run | The older build is canceled |
| Push while the trial is off | Actions decides alone |
| Push after turning it back on | A build starts by itself |

Then compare ordinary pull requests for a few days. Report the sample size, median and 90th percentile, and separate cold runs from cached ones. A cached Actions run can be as fast as Buildkite.

## 5. Turn it off

Set the pipeline's GitHub trigger to none. Nothing changes on GitHub while the check is not required. Pushes made while it is off are not built later, so push again or start a build by hand.

## 6. Before making it required

- The merge queue's candidate commit is judged too, not only the pull request head. See [Forge gate service](gate-service.md).
- The pipeline builds queue candidates. They arrive as pushes to `gh-readonly-queue/main/*`, not as pull requests, so a pipeline that builds pull requests only never sees them. A candidate has no pull request number, and a step that treats some pull requests differently, such as a release, has to recognize it from the branch name.
- Nothing else reads the old check names. Skillset's release waits for the Actions checks `check` and `skillset-ci` on the exact `main` commit before it publishes, so those jobs must keep running there after the merge decision moves.
- The queue candidate always gets the full run. A step that picks a shorter run with a script from the checkout, as Skillset's legend-only path does, lets a pull request change its own coverage. Actions has the same limit on pull requests and relies on the full run in the queue.
- The steps have a reviewed copy in this repository.
- Every job that Actions still owns has an agreed home.
- The repository's owner has approved the change, and the rollback is written down.

# Consumer pipeline steps

Reviewed copies of the Buildkite steps Forge runs for other repositories. Buildkite runs the steps saved in each pipeline's settings, not these files, because hosted agents cannot verify signed steps and a pull request must not change its own steps.

| File | Pipeline | Repository | Status |
| --- | --- | --- | --- |
| [`skillset-check.yml`](skillset-check.yml) | [skillset-check](https://buildkite.com/outfitter/skillset-check) | [skillset](https://github.com/outfitter-dev/skillset) | Trial, not required, publishes no GitHub status. Builds pull requests and merge queue candidates |
| [`trails-check.yml`](trails-check.yml) | [trails-check](https://buildkite.com/outfitter/trails-check) | [trails](https://github.com/outfitter-dev/trails) | Trial, not required |

To change a step, merge the change here first, then paste the merged file into the pipeline's settings and link the first build in the pull request. If the two differ, treat the settings as what ran and this file as what was reviewed, and correct whichever is wrong. Nothing compares them automatically yet.

See [Onboard a repository to Buildkite](../docs/consumer-onboarding.md) for how these steps are written.

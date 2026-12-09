const REPOSITORY = "https://github.com/outfitter-dev/forge.git";

/** Settings-owned jobs fetch their orchestration from one reviewed revision. */
export const linuxShadowPipeline = (trustedRevision: string) => {
  if (!/^[a-f0-9]{40}$/u.test(trustedRevision)) {
    throw new Error("The shadow bootstrap needs a full trusted commit SHA.");
  }
  return {
    steps: ["typecheck", "test"].map((checkId) => ({
      agents: { queue: "linux-medium" },
      checkout: { skip: true },
      command: [
        "set -euo pipefail",
        "umask 077",
        'trusted_root="$(mktemp -d /tmp/forge-shadow-trusted.XXXXXX)"',
        "export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null",
        `/usr/bin/git -c core.hooksPath=/dev/null clone --no-checkout ${REPOSITORY} "$trusted_root"`,
        `/usr/bin/git -C "$trusted_root" -c core.hooksPath=/dev/null checkout --detach ${trustedRevision}`,
        `/bin/bash "$trusted_root/qualification/linux-shadow/job.sh" ${checkId} "$trusted_root" ${trustedRevision}`,
      ]
        .join("\n")
        // Buildkite interpolation must preserve runtime shell variables.
        .replaceAll("$", () => "$$"),
      key: `shadow-${checkId}`,
      label: `Forge shadow ${checkId}`,
      timeout_in_minutes: 15,
    })),
  };
};

if (import.meta.main) {
  const [trustedRevision, ...extra] = Bun.argv.slice(2);
  if (trustedRevision === undefined || extra.length > 0) {
    throw new Error(
      "Usage: bun qualification/linux-shadow/pipeline.ts <trusted-sha>"
    );
  }
  console.log(JSON.stringify(linuxShadowPipeline(trustedRevision), null, 2));
}

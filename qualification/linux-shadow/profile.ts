import { digest } from "../../src/check-config.ts";
import type { CheckPlanProfile } from "../../src/check-plan-types.ts";

export const SHADOW_CONFIG = "examples/checks/forge-linux-v2.json";
export const SHADOW_ROUTE = "forge-pr-linux-medium";
export const SHADOW_PRODUCER = "buildkite:outfitter:forge-shadow:linux-medium";

/** The reviewed pilot profile keeps dependency and isolation assumptions explicit. */
export const shadowProfile = (
  revision: string,
  bun: string,
  lockfile: string
): CheckPlanProfile => ({
  legacyRequirements: { arch: "x64", os: "linux", toolchains: ["bun"] },
  repository: "outfitter-dev/forge",
  requiredChecks: ["typecheck", "test"],
  revision,
  routes: [
    {
      capabilities: { arch: "x64", os: "linux", toolchains: ["bun"] },
      id: SHADOW_ROUTE,
      isolationDigest: digest(
        "protected-parent;readonly-source-and-dependencies;unprivileged-tools-and-command;empty-environment;no-new-privileges"
      ),
      provenanceDigest: digest(
        JSON.stringify({ lockfile: digest(lockfile), revision })
      ),
      provenanceIdentity: SHADOW_PRODUCER,
      toolchainPins: { bun },
    },
  ],
  schemaVersion: 1,
});

import { bindings, defineConfig, exports } from "cf/config";

// Outfitter's Cloudflare account (SQV).
const accountId = "a99f870938c35bab699690600efd5a35";

/**
 * Multi-repository Forge gate service. It reads each configured repository's
 * `buildkite/<pipeline>` commit status posted by `buildkite[bot]` (from
 * `FORGE_REPOSITORIES`, falling back to `FORGE_REPOSITORY` /
 * `BUILDKITE_STATUS_CONTEXT` when omitted) and posts the "Forge gate" check run
 * with per-repository single-repo installation tokens. It holds no Buildkite
 * credentials. Secrets set outside this file, by `scripts/gate-app-convert.ts`:
 * GITHUB_APP_PRIVATE_KEY (a `secret_key` binding), GITHUB_APP_CLIENT_ID and
 * GITHUB_WEBHOOK_SECRET.
 */
export default defineConfig({
  accountId,
  worker: {
    compatibilityDate: "2026-11-01",
    domains: ["forge.outfitter.dev"],
    entrypoint: "./src/gate-service/worker.ts",
    env: {
      // Default single-repo fallback status context when FORGE_REPOSITORIES is
      // omitted, and buildkite[bot]'s GitHub user ID (the only trusted author).
      BUILDKITE_STATUS_CONTEXT: bindings.text("buildkite/forge-check"),
      BUILDKITE_STATUS_CREATOR_ID: bindings.text("157537426"),
      FORGE_GATE_COORDINATOR: bindings.durableObject({
        exportName: "ForgeGateCoordinator",
        worker: "forge",
      }),
      // The label that holds a pull request, from forge-gate.json.
      FORGE_HOLD_LABEL: bindings.text("forge:hold"),
      // Explicit allowlist mapping org-owned `owner/repo` -> `buildkite/<slug>`.
      FORGE_REPOSITORIES: bindings.text(
        JSON.stringify({
          "outfitter-dev/auth": "buildkite/auth-check",
          "outfitter-dev/climb": "buildkite/climb-check",
          "outfitter-dev/forge": "buildkite/forge-check",
          "outfitter-dev/logbook": "buildkite/logbook-check",
          "outfitter-dev/outpost": "buildkite/outpost-check",
          "outfitter-dev/ropes": "buildkite/ropes-check",
          "outfitter-dev/skillset": "buildkite/skillset-check",
        })
      ),
      // Default single-repo fallback when FORGE_REPOSITORIES is omitted.
      FORGE_REPOSITORY: bindings.text("outfitter-dev/forge"),
      GITHUB_ORGANIZATION: bindings.text("outfitter-dev"),
      PUBLIC_URL: bindings.text("https://forge.outfitter.dev"),
    },
    exports: {
      ForgeGateCoordinator: exports.durableObject({ storage: "sqlite" }),
    },
    name: "forge",
    observability: { enabled: true },
    previewUrls: false,
    workersDev: false,
  },
});

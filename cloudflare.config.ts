import { bindings, defineConfig } from "cf/config";

// Outfitter's Cloudflare account (SQV).
const accountId = "a99f870938c35bab699690600efd5a35";

/**
 * The Forge gate service. It reads Buildkite build records and posts the
 * report-only "Forge gate" check run. Secrets set outside this file:
 * BUILDKITE_API_TOKEN (read_builds), BUILDKITE_WEBHOOK_SECRET, and, from
 * `scripts/gate-app-convert.ts`, GITHUB_APP_PRIVATE_KEY (a `secret_key`
 * binding), GITHUB_APP_CLIENT_ID and GITHUB_WEBHOOK_SECRET.
 */
export default defineConfig({
  accountId,
  worker: {
    compatibilityDate: "2026-11-01",
    domains: ["forge.outfitter.dev"],
    entrypoint: "./src/gate-service/worker.ts",
    env: {
      BUILDKITE_API_TOKEN: bindings.secret(),
      BUILDKITE_ORGANIZATION: bindings.text("outfitter"),
      // Fails closed until set: no build matches a placeholder pipeline ID.
      BUILDKITE_PIPELINE_ID: bindings.text("01a24d62-94ab-4322-9b4c-73ac54809449"),
      BUILDKITE_PIPELINE_SLUG: bindings.text("forge-check"),
      BUILDKITE_STEP_KEY: bindings.text("forge-check"),
      BUILDKITE_WEBHOOK_SECRET: bindings.secret(),
      FORGE_REPOSITORY: bindings.text("outfitter-dev/forge"),
      GITHUB_ORGANIZATION: bindings.text("outfitter-dev"),
      PUBLIC_URL: bindings.text("https://forge.outfitter.dev"),
    },
    name: "forge",
    observability: { enabled: true },
    previewUrls: false,
    workersDev: false,
  },
});

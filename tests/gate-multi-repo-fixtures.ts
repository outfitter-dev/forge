import { createHmac } from "node:crypto";

import type { GateEnv } from "../src/gate-service/gate.ts";

export const MULTI_REPO_SECRET = "multi-repo-webhook-secret";
export const MULTI_REPO_HEAD = "a".repeat(40);
export const MULTI_REPO_BASE = "b".repeat(40);
export const MULTI_REPO_NOW = Date.parse("2026-12-10T21:00:00Z");

export const multiRepoBaseEnv = (
  overrides: Partial<GateEnv> = {}
): GateEnv => ({
  BUILDKITE_STATUS_CONTEXT: "buildkite/forge-check",
  BUILDKITE_STATUS_CREATOR_ID: "157537426",
  FORGE_HOLD_LABEL: "forge:hold",
  FORGE_REPOSITORIES: JSON.stringify({
    "outfitter-dev/auth": "buildkite/auth-check",
    "outfitter-dev/climb": "buildkite/climb-check",
    "outfitter-dev/forge": "buildkite/forge-check",
    "outfitter-dev/logbook": "buildkite/logbook-check",
    "outfitter-dev/outpost": "buildkite/outpost-check",
    "outfitter-dev/ropes": "buildkite/ropes-check",
    "outfitter-dev/skillset": "buildkite/skillset-check",
  }),
  FORGE_REPOSITORY: "outfitter-dev/forge",
  GITHUB_APP_CLIENT_ID: "Iv23test",
  GITHUB_ORGANIZATION: "outfitter-dev",
  GITHUB_WEBHOOK_SECRET: MULTI_REPO_SECRET,
  PUBLIC_URL: "https://forge.outfitter.dev",
  ...overrides,
});

export const signedMultiRepoWebhook = (
  event: string,
  payload: Record<string, unknown>
): Request => {
  const body = JSON.stringify(payload);
  const sig = `sha256=${createHmac("sha256", MULTI_REPO_SECRET).update(body).digest("hex")}`;
  return new Request("https://forge.outfitter.dev/webhooks/github", {
    body,
    headers: {
      "content-type": "application/json",
      "x-github-event": event,
      "x-hub-signature-256": sig,
    },
    method: "POST",
  });
};

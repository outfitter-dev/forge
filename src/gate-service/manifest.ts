import type { GateEnv } from "./gate.ts";

/**
 * The Forge gate App, as a GitHub App manifest. Release-slice permissions
 * (Actions read, Deployments write) are added later; workflows and
 * administration are never requested.
 */
export const gateAppManifest = (publicUrl: string) => ({
  default_events: [
    "check_run",
    "pull_request",
    "pull_request_review",
    "pull_request_review_thread",
    "push",
    "status",
  ],
  default_permissions: {
    checks: "write",
    contents: "read",
    metadata: "read",
    pull_requests: "read",
    statuses: "write",
  },
  description:
    "Posts the Forge gate check run from Buildkite build records. Never runs pull request code.",
  hook_attributes: { active: true, url: `${publicUrl}/webhooks/github` },
  name: "Forge gate",
  public: false,
  redirect_url: `${publicUrl}/setup/github-app/callback`,
  url: "https://github.com/outfitter-dev/forge",
});

const escapeHtml = (value: string): string =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");

const page = (body: string): Response =>
  new Response(
    `<!doctype html><meta charset="utf-8"><title>Forge gate setup</title><body style="font:16px system-ui;max-width:40rem;margin:3rem auto">${body}</body>`,
    {
      headers: {
        "cache-control": "no-store",
        "content-security-policy":
          "default-src 'none'; style-src 'unsafe-inline'; form-action https://github.com",
        "content-type": "text/html; charset=utf-8",
        "referrer-policy": "no-referrer",
      },
    }
  );

/** Starts GitHub's manifest flow for the org. An org owner clicks Create. */
export const manifestStartPage = (env: GateEnv): Response => {
  const manifest = escapeHtml(JSON.stringify(gateAppManifest(env.PUBLIC_URL)));
  const action = `https://github.com/organizations/${encodeURIComponent(env.GITHUB_ORGANIZATION)}/settings/apps/new`;
  return page(`<h1>Create the Forge gate App</h1>
<p>This opens GitHub with the Forge gate App manifest filled in. GitHub then sends you back here with a one-time code.</p>
<form action="${escapeHtml(action)}" method="post"><input type="hidden" name="manifest" value="${manifest}"><button type="submit">Create on GitHub</button></form>`);
};

/**
 * Shows the one-time code and the command that exchanges it on the owner's
 * machine. The Worker never exchanges the code itself, so it never sees the
 * private key and needs no Cloudflare API token.
 */
export const manifestCallbackPage = (code: string | null): Response => {
  if (code === null || !/^[A-Za-z0-9_-]{8,128}$/u.test(code)) {
    return page("<p>Missing or invalid code.</p>");
  }
  return page(`<h1>Finish creating the Forge gate App</h1>
<p>Run this from a forge checkout within the hour. It exchanges the code, stores the key and webhook secret as Worker secrets, and writes nothing to disk.</p>
<pre>bun scripts/gate-app-convert.ts ${code}</pre>
<p>The code works once. Close this tab when the command has finished.</p>`);
};

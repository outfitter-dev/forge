/**
 * The Outfitter Forge App, as a GitHub App manifest. Release-slice permissions
 * (Actions read, Deployments write) are added later; workflows and
 * administration are never requested.
 *
 * `redirectUrl` is a loopback address served by `scripts/gate-app-convert.ts`,
 * so the one-time code GitHub returns never reaches the Worker or its logs.
 */
export const gateAppManifest = (publicUrl: string, redirectUrl: string) => ({
  default_events: [
    "check_run",
    "pull_request",
    "pull_request_review",
    "pull_request_review_comment",
    "pull_request_review_thread",
    "push",
    "status",
  ],
  default_permissions: {
    checks: "write",
    contents: "read",
    metadata: "read",
    pull_requests: "read",
    statuses: "read",
  },
  description:
    "Posts the Forge gate check run from the Buildkite commit status. Never runs pull request code.",
  hook_attributes: { active: true, url: `${publicUrl}/webhooks/github` },
  name: "Outfitter Forge",
  public: false,
  redirect_url: redirectUrl,
  url: "https://github.com/outfitter-dev/forge",
});

const escapeHtml = (value: string): string =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");

/** The page an org owner opens to send the manifest to GitHub. */
export const manifestFormPage = (options: {
  manifest: ReturnType<typeof gateAppManifest>;
  organization: string;
  state: string;
}): string => {
  const action = `https://github.com/organizations/${encodeURIComponent(options.organization)}/settings/apps/new?state=${encodeURIComponent(options.state)}`;
  const manifest = escapeHtml(JSON.stringify(options.manifest));
  return `<!doctype html><meta charset="utf-8"><title>Outfitter Forge setup</title><body style="font:16px system-ui;max-width:40rem;margin:3rem auto"><h1>Create the Outfitter Forge App</h1>
<p>This opens GitHub with the Outfitter Forge App manifest filled in. Click Create there; GitHub then returns to this machine and the setup script finishes.</p>
<form action="${escapeHtml(action)}" method="post"><input type="hidden" name="manifest" value="${manifest}"><button type="submit">Create on GitHub</button></form></body>`;
};

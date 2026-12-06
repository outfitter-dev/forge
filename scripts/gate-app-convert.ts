// Finishes GitHub's App manifest flow for the Forge gate App.
//
// Usage: bun scripts/gate-app-convert.ts <code>
//
// Exchanges the one-time code for the App's credentials and stores them as
// secrets on the `forge` Worker with `cf`. The private key goes into a
// non-extractable `secret_key` binding. Nothing is written to disk and no
// secret is printed. The key is passed to `cf` as an argument, so it is
// visible to this machine's process list for the second the command runs.
import { createPrivateKey } from "node:crypto";

const WORKER = "forge";
const code = process.argv[2] ?? "";
if (!/^[A-Za-z0-9_-]{8,128}$/u.test(code)) {
  console.error("usage: bun scripts/gate-app-convert.ts <code>");
  process.exit(2);
}

const response = await fetch(
  `https://api.github.com/app-manifests/${code}/conversions`,
  {
    headers: {
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
    },
    method: "POST",
  }
);
if (!response.ok) {
  console.error(
    `GitHub refused the code (${response.status}). Codes work once and expire after an hour.`
  );
  process.exit(1);
}
const app = (await response.json()) as {
  client_id: string;
  html_url: string;
  id: number;
  pem: string;
  slug: string;
  webhook_secret: string | null;
};

// GitHub issues PKCS#1; the Workers secret_key binding imports PKCS#8.
const pkcs8 = createPrivateKey(app.pem)
  .export({ format: "der", type: "pkcs8" })
  .toString("base64");

const cf = async (name: string, args: string[]) => {
  const child = Bun.spawn(
    [
      "bunx",
      "cf",
      "workers",
      "secrets",
      "update",
      name,
      "--worker",
      WORKER,
      "--quiet",
      ...args,
    ],
    { stderr: "inherit", stdout: "ignore" }
  );
  if ((await child.exited) !== 0) {
    console.error(
      `cf could not set ${name}. The App exists (${app.html_url}); delete it and start again.`
    );
    process.exit(1);
  }
};

await cf("GITHUB_APP_PRIVATE_KEY", [
  "--type",
  "secret_key",
  "--format",
  "pkcs8",
  "--algorithm",
  JSON.stringify({ hash: "SHA-256", name: "RSASSA-PKCS1-v1_5" }),
  "--usages",
  "sign",
  "--key-base64",
  pkcs8,
]);
if (app.webhook_secret) {
  await cf("GITHUB_WEBHOOK_SECRET", [
    "--type",
    "secret_text",
    "--text",
    app.webhook_secret,
  ]);
}
await cf("GITHUB_APP_CLIENT_ID", [
  "--type",
  "secret_text",
  "--text",
  app.client_id,
]);

console.log(`Created ${app.slug} (App ID ${app.id}): ${app.html_url}`);
console.log("Next: install it on outfitter-dev/forge only.");

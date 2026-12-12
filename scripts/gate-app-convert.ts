// Creates the Outfitter Forge App through GitHub's manifest flow and stores its
// credentials as secrets on the `forge` Worker.
//
// Usage: bun scripts/gate-app-convert.ts
//
// Serves the manifest form on a loopback port and prints its address. Open
// it as an org owner and click Create on GitHub. GitHub sends the one-time
// code back to this loopback address, so it never reaches the Worker or its
// logs. The script exchanges the code, then pipes each secret to `cf` on
// stdin (never as an argument). The private key goes into a non-extractable
// `secret_key` binding. Nothing is written to disk and no secret is printed.
import { createPrivateKey, randomBytes, timingSafeEqual } from "node:crypto";

import {
  gateAppManifest,
  manifestFormPage,
} from "../src/gate-service/manifest.ts";
import { parseGateApp } from "./gate-app-response.ts";

const WORKER = "forge";
const ORGANIZATION = "outfitter-dev";
const PUBLIC_URL = "https://forge.outfitter.dev";
const CODE = /^[A-Za-z0-9_-]{8,128}$/u;
const state = randomBytes(24).toString("base64url");

const sameState = (value: string | null): boolean =>
  value !== null &&
  value.length === state.length &&
  timingSafeEqual(Buffer.from(value), Buffer.from(state));

const html = (body: string, status = 200): Response =>
  new Response(body, {
    headers: {
      "cache-control": "no-store",
      "content-security-policy":
        "default-src 'none'; style-src 'unsafe-inline'; form-action https://github.com",
      "content-type": "text/html; charset=utf-8",
      "referrer-policy": "no-referrer",
    },
    status,
  });

const { promise: codeReceived, resolve: receiveCode } =
  Promise.withResolvers<string>();

const server = Bun.serve({
  fetch(request: Request): Response {
    const url = new URL(request.url);
    if (url.pathname === "/") {
      return html(
        manifestFormPage({
          manifest: gateAppManifest(
            PUBLIC_URL,
            `${server.url.origin}/callback`
          ),
          organization: ORGANIZATION,
          state,
        })
      );
    }
    if (url.pathname === "/callback") {
      const code = url.searchParams.get("code");
      if (
        !sameState(url.searchParams.get("state")) ||
        code === null ||
        code === "" ||
        !CODE.test(code)
      ) {
        return html("<p>Missing or invalid code.</p>", 400);
      }
      receiveCode(code);
      return html(
        "<p>Got it. Return to the terminal; you can close this tab.</p>"
      );
    }
    return new Response("not found\n", { status: 404 });
  },
  hostname: "127.0.0.1",
  port: 0,
});

console.log(
  `Open ${server.url.origin}/ as an outfitter-dev owner and click Create.`
);
const code = await codeReceived;
await server.stop();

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
const app = parseGateApp(await response.json());
if (app === null) {
  console.error("GitHub returned a malformed App conversion response.");
  process.exit(1);
}

const { html_url: appUrl } = app;
// GitHub issues PKCS#1; the Workers secret_key binding imports PKCS#8.
const pkcs8 = createPrivateKey(app.pem)
  .export({ format: "der", type: "pkcs8" })
  .toString("base64");

// `cf` reads `@/dev/stdin` as the value, so secrets stay out of argv.
const cf = async (name: string, args: string[], value: string) => {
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
    { stderr: "inherit", stdin: new Blob([value]), stdout: "ignore" }
  );
  if ((await child.exited) !== 0) {
    console.error(
      `cf could not set ${name}. The App exists (${appUrl}); delete it and start again.`
    );
    process.exit(1);
  }
};

await cf(
  "GITHUB_APP_PRIVATE_KEY",
  [
    "--type",
    "secret_key",
    "--format",
    "pkcs8",
    "--algorithm",
    JSON.stringify({ hash: "SHA-256", name: "RSASSA-PKCS1-v1_5" }),
    "--usages",
    "sign",
    "--key-base64",
    "@/dev/stdin",
  ],
  pkcs8
);
if (app.webhook_secret !== null && app.webhook_secret !== "") {
  await cf(
    "GITHUB_WEBHOOK_SECRET",
    ["--type", "secret_text", "--text", "@/dev/stdin"],
    app.webhook_secret
  );
}
await cf(
  "GITHUB_APP_CLIENT_ID",
  ["--type", "secret_text", "--text", "@/dev/stdin"],
  app.client_id
);

console.log(`Created ${app.slug} (App ID ${app.id}): ${appUrl}`);
console.log("Next: install it on outfitter-dev/forge only.");

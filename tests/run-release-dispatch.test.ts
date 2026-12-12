import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash, generateKeyPairSync } from "node:crypto";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import type { ReleaseAuthorization } from "../src/index.ts";
import { readReleaseLedger } from "../src/release-ledger-store.ts";
import { verifyReleaseDigestSignature } from "../src/release-signature.ts";
import { runReleaseDispatch } from "../src/run-release-dispatch.ts";
import { textBody } from "./fetch-fixtures.ts";

const authorization: ReleaseAuthorization = {
  expiresAt: "2026-12-04T13:00:00Z",
  integrity: `sha512-${createHash("sha512").update("canary").digest("base64")}`,
  packageName: "@example/canary",
  publisher: {
    dispatcher: "example-forge[bot]",
    environment: "npm-forge",
    repository: "example/forge",
    workflowPath: ".github/workflows/npm-publish.yml",
    workflowSha: "b".repeat(40),
  },
  releaseId: "canary-0.0.1",
  sourceRepository: "example/forge",
  sourceSha: "a".repeat(40),
  tag: "latest",
  version: "0.0.1",
};
const keys = generateKeyPairSync("ml-dsa-65");
const publicPem = keys.publicKey.export({ format: "pem", type: "spki" });

let dir = "";
const file = (name: string) => path.join(dir, name);
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "forge-release-dispatch-"));
  await writeFile(file("authorization.json"), JSON.stringify(authorization));
  await writeFile(
    file("forge.key"),
    keys.privateKey.export({ format: "pem", type: "pkcs8" })
  );
  await writeFile(
    file("rsa.key"),
    generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({
      format: "pem",
      type: "pkcs8",
    })
  );
});
afterEach(async () => {
  await rm(dir, { force: true, recursive: true });
});

const recorder = () => {
  const bodies: unknown[] = [];
  const fetch = Object.assign(
    (_url: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(textBody(init?.body)));
      return Promise.resolve(
        Response.json(
          {
            html_url: "https://github.com/example/forge/actions/runs/9",
            workflow_run_id: 9,
          },
          { status: 200 }
        )
      );
    },
    { preconnect: globalThis.fetch.preconnect }
  );
  return { bodies, fetch };
};

const args = (overrides: Record<string, string> = {}) => [
  "start",
  file("authorization.json"),
  "--state",
  file("state"),
  "--signing-key",
  overrides.key ?? file("forge.key"),
  "--package-dir",
  overrides.packageDir ?? "canary",
  "--ref",
  "main",
];

const runtime = (fetch: typeof globalThis.fetch, token = "ghs_test") => ({
  env: { FORGE_RELEASE_GITHUB_TOKEN: token },
  fetch,
  now: () => new Date("2026-12-04T12:00:00Z"),
});

describe("forge release start", () => {
  test("claims, records, signs and dispatches once", async () => {
    const { bodies, fetch } = recorder();
    const document = await runReleaseDispatch(args(), runtime(fetch));
    expect(document).toMatchObject({
      claim: { decision: "claim" },
      dispatch: { runId: 9, status: "dispatched" },
      kind: "forge-release-start",
    });
    expect(bodies).toHaveLength(1);
    const [body] = bodies;
    if (
      typeof body !== "object" ||
      body === null ||
      !("inputs" in body) ||
      typeof body.inputs !== "object" ||
      body.inputs === null ||
      !("digest" in body.inputs) ||
      typeof body.inputs.digest !== "string" ||
      !("signature" in body.inputs) ||
      typeof body.inputs.signature !== "string"
    ) {
      throw new TypeError("Expected dispatch inputs");
    }
    const { digest, signature } = body.inputs;
    expect(verifyReleaseDigestSignature(digest, signature, publicPem)).toBe(
      true
    );
    expect(await readReleaseLedger(file("state"))).toHaveLength(1);
  });

  test("a second run is refused as replayed and dispatches nothing", async () => {
    await runReleaseDispatch(args(), runtime(recorder().fetch));
    const { bodies, fetch } = recorder();
    expect(await runReleaseDispatch(args(), runtime(fetch))).toMatchObject({
      claim: { decision: "refuse", reason: "replayed" },
      dispatch: null,
    });
    expect(bodies).toHaveLength(0);
  });

  test.each([
    ["an unusable package directory", args({ packageDir: "../x" }), "ghs_test"],
    ["a key that is not ML-DSA-65", args({ key: "" }), "ghs_test"],
    ["no token", args(), ""],
  ])("%s is unusable input and spends nothing", async (name, given, token) => {
    const withKey =
      name === "a key that is not ML-DSA-65"
        ? given.map((value) => (value === "" ? file("rsa.key") : value))
        : given;
    const { bodies, fetch } = recorder();
    expect(
      await runReleaseDispatch(withKey, runtime(fetch, token))
    ).toMatchObject({ kind: "forge-release-start-input-error" });
    expect(bodies).toHaveLength(0);
    expect(await readReleaseLedger(file("state"))).toEqual([]);
  });

  test("a state directory other users can enter is unusable input", async () => {
    await mkdir(file("state"));
    await chmod(file("state"), 0o755);
    const { bodies, fetch } = recorder();
    expect(await runReleaseDispatch(args(), runtime(fetch))).toMatchObject({
      kind: "forge-release-start-input-error",
    });
    expect(bodies).toHaveLength(0);
  });
});

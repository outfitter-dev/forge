import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { SLSA_PROVENANCE_PREDICATE_V1 } from "../src/index.ts";
import type { ReleaseAuthorization } from "../src/index.ts";
import { runReleaseReconcile } from "../src/run-release-reconcile.ts";

const integrity = `sha512-${createHash("sha512").update("canary-0.0.2").digest("base64")}`;
const otherIntegrity = `sha512-${createHash("sha512").update("other-tarball").digest("base64")}`;

const authorization: ReleaseAuthorization = {
  expiresAt: "2026-12-10T13:00:00Z",
  integrity,
  packageName: "@outfitter/forge-publish-canary",
  publisher: {
    dispatcher: "forge-release[bot]",
    environment: "npm-forge",
    repository: "outfitter-dev/forge",
    workflowPath: ".github/workflows/npm-publish.yml",
    workflowSha: "b".repeat(40),
  },
  releaseId: "canary-0.0.2",
  sourceRepository: "outfitter-dev/forge",
  sourceSha: "a".repeat(40),
  tag: "latest",
  version: "0.0.2",
};

const matchingPackument = (overrides?: { integrity?: string }) => ({
  "dist-tags": {
    latest: authorization.version,
  },
  name: authorization.packageName,
  versions: {
    [authorization.version]: {
      dist: {
        attestations: {
          provenance: {
            predicateType: SLSA_PROVENANCE_PREDICATE_V1,
          },
        },
        integrity: overrides?.integrity ?? authorization.integrity,
      },
      name: authorization.packageName,
      version: authorization.version,
    },
  },
});

const noopFetch = () => Promise.reject(new Error("should not fetch"));

const noopRuntime = (env: Record<string, string | undefined> = {}) => ({
  env,
  fetch: noopFetch,
  now: () => 1_700_000_000_000,
});

describe("runReleaseReconcile and CLI exit codes", () => {
  let tempDir = "";
  let authPath = "";

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), "forge-release-reconcile-"));
    authPath = path.join(tempDir, "authorization.json");
    await writeFile(authPath, JSON.stringify(authorization));
  });

  afterEach(async () => {
    await rm(tempDir, { force: true, recursive: true });
  });

  test("rejects missing token when --run-id is given, bad flags, and invalid authorization", async () => {
    expect(
      await runReleaseReconcile(
        ["reconcile", authPath, "--run-id", "42"],
        noopRuntime({})
      )
    ).toMatchObject({
      diagnostic: "Missing FORGE_RELEASE_GITHUB_TOKEN",
      kind: "forge-release-reconcile-input-error",
    });

    expect(
      await runReleaseReconcile(
        ["reconcile", authPath, "--run-id", "42"],
        noopRuntime({ FORGE_RELEASE_GITHUB_TOKEN: "" })
      )
    ).toMatchObject({
      diagnostic: "Missing FORGE_RELEASE_GITHUB_TOKEN",
      kind: "forge-release-reconcile-input-error",
    });

    expect(
      await runReleaseReconcile(
        ["reconcile", authPath, "--registry", "http://registry.npmjs.org"],
        noopRuntime()
      )
    ).toMatchObject({ kind: "forge-release-reconcile-input-error" });

    expect(
      await runReleaseReconcile(
        ["reconcile", authPath, "--max-attempts", "0"],
        noopRuntime()
      )
    ).toMatchObject({ kind: "forge-release-reconcile-input-error" });

    expect(
      await runReleaseReconcile(
        ["reconcile", path.join(tempDir, "missing.json")],
        noopRuntime()
      )
    ).toMatchObject({ kind: "forge-release-reconcile-input-error" });

    const invalidAuthPath = path.join(tempDir, "bad-auth.json");
    await writeFile(invalidAuthPath, JSON.stringify({ nope: true }));
    expect(
      await runReleaseReconcile(["reconcile", invalidAuthPath], noopRuntime())
    ).toMatchObject({ kind: "forge-release-reconcile-input-error" });
  });

  test("CLI exits 0 for published, 1 for pending/blocked, and 2 for unusable input", async () => {
    let mode: "published" | "missing" | "conflict" = "published";
    const server = Bun.serve({
      fetch() {
        if (mode === "missing") {
          return new Response("Not Found", { status: 404 });
        }
        if (mode === "conflict") {
          return Response.json(
            matchingPackument({ integrity: otherIntegrity })
          );
        }
        return Response.json(matchingPackument());
      },
      hostname: "127.0.0.1",
      port: 0,
    });
    const registryUrl = `http://127.0.0.1:${server.port}`;
    const cli = path.join(import.meta.dir, "../src/forge-cli.ts");
    const run = async (extraArgs: string[]) => {
      const child = Bun.spawn(
        [
          process.execPath,
          cli,
          "release",
          "reconcile",
          authPath,
          "--registry",
          registryUrl,
          "--no-wait",
          ...extraArgs,
        ],
        {
          env: { PATH: process.env.PATH ?? "" },
          stderr: "pipe",
          stdin: "ignore",
          stdout: "pipe",
        }
      );
      const [exitCode, stdout] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
      ]);
      return { exitCode, stdout };
    };
    try {
      mode = "published";
      const ok = await run([]);
      expect(ok.exitCode).toBe(0);
      expect(JSON.parse(ok.stdout)).toMatchObject({
        kind: "forge-release-reconcile",
        status: "published",
      });

      mode = "missing";
      const pending = await run([]);
      expect(pending.exitCode).toBe(1);
      expect(JSON.parse(pending.stdout)).toMatchObject({
        kind: "forge-release-reconcile",
        status: "pending",
      });

      mode = "conflict";
      const blocked = await run([]);
      expect(blocked.exitCode).toBe(1);
      expect(JSON.parse(blocked.stdout)).toMatchObject({
        kind: "forge-release-reconcile",
        status: "blocked",
      });

      const missingToken = await run(["--run-id", "123"]);
      expect(missingToken.exitCode).toBe(2);
      expect(JSON.parse(missingToken.stdout)).toMatchObject({
        kind: "forge-release-reconcile-input-error",
      });
    } finally {
      await server.stop(true);
    }
  });
});

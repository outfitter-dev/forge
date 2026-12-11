import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  claimReleaseAuthorization,
  computeTarballIntegrity,
  DEFAULT_RELEASE_ENVIRONMENT,
  DEFAULT_RELEASE_WORKFLOW_PATH,
  inspectPackedManifest,
  issueReleaseAuthorization,
  parseNpmPackFilename,
  releaseAuthorizationDigest,
} from "../src/index.ts";
import { runReleaseIssue } from "../src/run-release-issue.ts";

const sampleTarball = Buffer.from("forge offline tarball bytes");
const sampleIntegrity = computeTarballIntegrity(sampleTarball);
const sourceSha = "a".repeat(40);
const workflowSha = "b".repeat(40);
const fixedNow = new Date("2026-12-10T12:00:00.750Z");

describe("release-issue pure helpers", () => {
  test("inspectPackedManifest accepts valid manifests and rejects target overrides", () => {
    expect(
      inspectPackedManifest({
        name: "@example/pkg",
        publishConfig: { access: "public" },
        version: "1.2.3",
      })
    ).toEqual({
      manifest: { name: "@example/pkg", version: "1.2.3" },
      ok: true,
    });

    for (const bad of [
      null,
      [],
      { version: "1.0.0" },
      { name: "@example/pkg" },
      { name: 123, version: "1.0.0" },
      { name: "@example/pkg", publishConfig: "public", version: "1.0.0" },
      {
        name: "@example/pkg",
        publishConfig: { tag: "next" },
        version: "1.0.0",
      },
      {
        name: "@example/pkg",
        publishConfig: { registry: "https://registry.example/" },
        version: "1.0.0",
      },
      {
        name: "@example/pkg",
        publishConfig: { "@example:registry": "https://registry.example/" },
        version: "1.0.0",
      },
    ]) {
      expect(inspectPackedManifest(bad)).toMatchObject({ ok: false });
    }
  });

  test("parseNpmPackFilename extracts one safe tarball basename", () => {
    expect(
      parseNpmPackFilename(
        JSON.stringify([{ filename: "example-pkg-1.2.3.tgz" }])
      )
    ).toBe("example-pkg-1.2.3.tgz");

    for (const bad of [
      "not json",
      "[]",
      JSON.stringify([{ filename: "a.tgz" }, { filename: "b.tgz" }]),
      JSON.stringify([{ filename: "../escape.tgz" }]),
      JSON.stringify([{ filename: "sub/pkg.tgz" }]),
      JSON.stringify([{ filename: "pkg.zip" }]),
      JSON.stringify([{}]),
    ]) {
      expect(parseNpmPackFilename(bad)).toBeNull();
    }
  });

  test("issueReleaseAuthorization applies defaults, validates digest and claim lifetime", () => {
    const result = issueReleaseAuthorization({
      dispatcher: "forge-release[bot]",
      integrity: sampleIntegrity,
      now: fixedNow,
      packageName: "@example/canary",
      repository: "example/forge",
      sourceSha,
      tag: "latest",
      version: "0.0.2",
      workflowSha,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    const { document } = result;
    expect(document.kind).toBe("forge-release-issue");
    expect(document.schemaVersion).toBe(1);
    expect(document.packageName).toBe("@example/canary");
    expect(document.version).toBe("0.0.2");
    expect(document.integrity).toBe(sampleIntegrity);
    expect(document.authorization.publisher).toEqual({
      dispatcher: "forge-release[bot]",
      environment: DEFAULT_RELEASE_ENVIRONMENT,
      repository: "example/forge",
      workflowPath: DEFAULT_RELEASE_WORKFLOW_PATH,
      workflowSha,
    });
    expect(document.authorization.sourceRepository).toBe("example/forge");
    expect(document.authorization.expiresAt).toBe("2026-12-10T12:30:00Z");
    expect(releaseAuthorizationDigest(document.authorization)).toBe(
      document.digest
    );
    expect(
      claimReleaseAuthorization(
        document.authorization,
        [],
        "2026-12-10T12:00:00Z"
      )
    ).toMatchObject({
      decision: "claim",
      digest: document.digest,
    });
  });

  test("issueReleaseAuthorization enforces 24h lifetime bound and authorization rules", () => {
    const exactDay = issueReleaseAuthorization({
      dispatcher: "forge-release[bot]",
      environment: "npm-custom",
      integrity: sampleIntegrity,
      now: fixedNow,
      packageName: "@example/canary",
      releaseId: "release-24h",
      repository: "example/forge",
      sourceSha,
      tag: "next",
      ttlSeconds: 86_400,
      version: "0.0.2-rc.1",
      workflowPath: ".github/workflows/custom.yml",
      workflowSha,
    });
    expect(exactDay.ok).toBe(true);

    expect(
      issueReleaseAuthorization({
        dispatcher: "forge-release[bot]",
        integrity: sampleIntegrity,
        now: fixedNow,
        packageName: "@example/canary",
        repository: "example/forge",
        sourceSha,
        tag: "latest",
        ttlSeconds: 86_401,
        version: "0.0.2",
        workflowSha,
      })
    ).toEqual({ ok: false, reason: "lifetime-too-long" });

    // Prerelease may not target latest.
    expect(
      issueReleaseAuthorization({
        dispatcher: "forge-release[bot]",
        integrity: sampleIntegrity,
        now: fixedNow,
        packageName: "@example/canary",
        repository: "example/forge",
        sourceSha,
        tag: "latest",
        version: "0.0.2-beta.1",
        workflowSha,
      })
    ).toEqual({ ok: false, reason: "invalid-authorization" });

    // Build metadata is refused.
    expect(
      issueReleaseAuthorization({
        dispatcher: "forge-release[bot]",
        integrity: sampleIntegrity,
        now: fixedNow,
        packageName: "@example/canary",
        repository: "example/forge",
        sourceSha,
        tag: "latest",
        version: "0.0.2+build.1",
        workflowSha,
      })
    ).toEqual({ ok: false, reason: "invalid-authorization" });

    expect(
      issueReleaseAuthorization({
        dispatcher: "forge-release[bot]",
        integrity: sampleIntegrity,
        now: new Date(Number.NaN),
        packageName: "@example/canary",
        repository: "example/forge",
        sourceSha,
        tag: "latest",
        version: "0.0.2",
        workflowSha,
      })
    ).toEqual({ ok: false, reason: "invalid-clock" });
  });
});

const baseIssueArgs = (extra: string[] = []) => [
  "issue",
  "--package-dir",
  "canary",
  "--repository",
  "example/forge",
  "--source-sha",
  sourceSha,
  "--workflow-sha",
  workflowSha,
  "--dispatcher",
  "forge-release[bot]",
  "--tag",
  "latest",
  ...extra,
];

describe("runReleaseIssue with injected pack", () => {
  test("emits a validated authorization without spawning npm", async () => {
    const document = await runReleaseIssue(
      baseIssueArgs(["--release-id", "canary-0.0.2", "--ttl-seconds", "900"]),
      {
        now: () => fixedNow,
        pack: () =>
          Promise.resolve({
            artifact: {
              integrity: sampleIntegrity,
              manifest: { name: "@example/canary", version: "0.0.2" },
            },
            ok: true,
          }),
      }
    );
    expect(document).toMatchObject({
      authorization: {
        expiresAt: "2026-12-10T12:15:00Z",
        releaseId: "canary-0.0.2",
      },
      integrity: sampleIntegrity,
      kind: "forge-release-issue",
      packageName: "@example/canary",
      schemaVersion: 1,
      version: "0.0.2",
    });
  });

  test.each([
    ["missing required flag", ["issue", "--package-dir", "canary"]],
    ["unknown flag", baseIssueArgs(["--unknown", "value"])],
    ["duplicate flag", baseIssueArgs(["--tag", "next"])],
    ["zero ttl", baseIssueArgs(["--ttl-seconds", "0"])],
    ["non-numeric ttl", baseIssueArgs(["--ttl-seconds", "10s"])],
    ["ttl over 24h", baseIssueArgs(["--ttl-seconds", "86401"])],
  ])("returns input error for %s", async (_label, given) => {
    let packed = false;
    const document = await runReleaseIssue(given, {
      now: () => fixedNow,
      pack: () => {
        packed = true;
        return Promise.resolve({
          artifact: {
            integrity: sampleIntegrity,
            manifest: { name: "@example/canary", version: "0.0.2" },
          },
          ok: true,
        });
      },
    });
    expect(document).toMatchObject({ kind: "forge-release-issue-input-error" });
    expect(packed).toBe(false);
  });
});

describe("forge release issue offline npm pack integration", () => {
  let tempRoot = "";

  beforeEach(async () => {
    tempRoot = await mkdtemp(path.join(tmpdir(), "forge-release-issue-test-"));
  });

  afterEach(async () => {
    await rm(tempRoot, { force: true, recursive: true });
  });

  test("packs a disposable package with --ignore-scripts and cleans up temp tarballs", async () => {
    await writeFile(
      path.join(tempRoot, "package.json"),
      JSON.stringify({
        files: ["index.js"],
        main: "index.js",
        name: "@example/offline-pack",
        publishConfig: { access: "public" },
        scripts: {
          prepack: "exit 1",
          prepare: "exit 1",
        },
        version: "1.2.3",
      })
    );
    await writeFile(
      path.join(tempRoot, "index.js"),
      "export const ok = true;\n"
    );

    const document = await runReleaseIssue(
      [
        "issue",
        "--package-dir",
        tempRoot,
        "--repository",
        "example/forge",
        "--source-sha",
        sourceSha,
        "--workflow-sha",
        workflowSha,
        "--dispatcher",
        "forge-release[bot]",
        "--tag",
        "latest",
        "--release-id",
        "offline-pack-1.2.3",
      ],
      {
        env: process.env,
        now: () => fixedNow,
      }
    );

    expect(document.kind).toBe("forge-release-issue");
    if (document.kind !== "forge-release-issue") {
      return;
    }
    expect(document.packageName).toBe("@example/offline-pack");
    expect(document.version).toBe("1.2.3");
    expect(document.integrity).toMatch(/^sha512-[A-Za-z0-9+/]{86}==$/u);
    expect(releaseAuthorizationDigest(document.authorization)).toBe(
      document.digest
    );
    // No tarball was written into the package directory itself.
    const entries = await readdir(tempRoot);
    expect(entries.toSorted()).toEqual(["index.js", "package.json"]);
  });

  test.each([
    ["publishConfig.tag", { tag: "next" }],
    ["publishConfig.registry", { registry: "https://registry.example/" }],
    [
      "scoped publishConfig registry",
      { "@example:registry": "https://registry.example/" },
    ],
  ])("rejects a packed package setting %s", async (_label, publishConfig) => {
    await writeFile(
      path.join(tempRoot, "package.json"),
      JSON.stringify({
        files: ["index.js"],
        name: "@example/offline-pack",
        publishConfig,
        version: "1.2.3",
      })
    );
    await writeFile(
      path.join(tempRoot, "index.js"),
      "export const ok = true;\n"
    );

    const document = await runReleaseIssue(
      [
        "issue",
        "--package-dir",
        tempRoot,
        "--repository",
        "example/forge",
        "--source-sha",
        sourceSha,
        "--workflow-sha",
        workflowSha,
        "--dispatcher",
        "forge-release[bot]",
        "--tag",
        "latest",
      ],
      {
        env: process.env,
        now: () => fixedNow,
      }
    );
    expect(document).toMatchObject({ kind: "forge-release-issue-input-error" });
  });

  test("CLI exits 0 on valid package and 2 on invalid input", async () => {
    await writeFile(
      path.join(tempRoot, "package.json"),
      JSON.stringify({
        files: ["index.js"],
        name: "@example/cli-pack",
        version: "0.1.0",
      })
    );
    await writeFile(
      path.join(tempRoot, "index.js"),
      "export const ok = true;\n"
    );
    const cli = path.join(import.meta.dir, "../src/forge-cli.ts");

    const ok = Bun.spawnSync(
      [
        process.execPath,
        cli,
        "release",
        "issue",
        "--package-dir",
        tempRoot,
        "--repository",
        "example/forge",
        "--source-sha",
        sourceSha,
        "--workflow-sha",
        workflowSha,
        "--dispatcher",
        "forge-release[bot]",
        "--tag",
        "latest",
      ],
      { env: process.env }
    );
    expect(ok.exitCode).toBe(0);
    expect(JSON.parse(ok.stdout.toString())).toMatchObject({
      kind: "forge-release-issue",
      packageName: "@example/cli-pack",
      schemaVersion: 1,
      version: "0.1.0",
    });

    const bad = Bun.spawnSync([process.execPath, cli, "release", "issue"], {
      env: process.env,
    });
    expect(bad.exitCode).toBe(2);
    expect(JSON.parse(bad.stdout.toString())).toMatchObject({
      kind: "forge-release-issue-input-error",
      schemaVersion: 1,
    });
  });
});

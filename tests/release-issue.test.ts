import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  claimReleaseAuthorization,
  computeTarballIntegrity,
  DEFAULT_RELEASE_ENVIRONMENT,
  DEFAULT_RELEASE_WORKFLOW_PATH,
  inspectPackedManifest,
  issueReleaseAuthorization,
  packPackageDirectory,
  parseNpmPackFilename,
  releaseAuthorizationDigest,
} from "../src/index.ts";
import { runReleaseIssue } from "../src/run-release-issue.ts";

const sampleTarball = Buffer.from("forge offline tarball bytes");
const sampleIntegrity = computeTarballIntegrity(sampleTarball);
const sourceSha = "a".repeat(40);
const workflowSha = "b".repeat(40);
const fixedNow = new Date("2026-12-10T12:00:00.750Z");
const hasNpm = Bun.which("npm") !== null;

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

/**
 * Offline fake `npm` binary for containers without host `npm` (such as Buildkite
 * Linux agents). Verifies the exact `npm pack --ignore-scripts --pack-destination <dir> --loglevel=error`
 * invocation and builds a real `.tgz` via `tar -czf`.
 */
const installFakeNpm = async (binDir: string): Promise<void> => {
  const script = `#!/bin/sh
set -eu
if [ "$#" -ne 5 ] || [ "$1" != "pack" ] || [ "$2" != "--ignore-scripts" ] || [ "$3" != "--pack-destination" ] || [ "$5" != "--loglevel=error" ]; then
  echo "unexpected npm args: $*" >&2
  exit 1
fi
dest="$4"
stage="$dest/.stage-$$"
mkdir -p "$stage/package"
cp package.json "$stage/package/package.json"
if [ -f index.js ]; then
  cp index.js "$stage/package/index.js"
fi
file="offline-package-1.2.3.tgz"
tar -czf "$dest/$file" -C "$stage" package
rm -rf "$stage"
printf '%s\\n' "$file"
`;
  const npmPath = path.join(binDir, "npm");
  await writeFile(npmPath, script);
  await chmod(npmPath, 0o755);
};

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

  test("issueReleaseAuthorization enforces 24h lifetime bound, clock overflow, and authorization rules", () => {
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

    // Date overflow near max JS Date (+8.64e15 ms) fails closed as invalid-clock.
    expect(
      issueReleaseAuthorization({
        dispatcher: "forge-release[bot]",
        integrity: sampleIntegrity,
        now: new Date(8_640_000_000_000_000),
        packageName: "@example/canary",
        repository: "example/forge",
        sourceSha,
        tag: "latest",
        ttlSeconds: 60,
        version: "0.0.2",
        workflowSha,
      })
    ).toEqual({ ok: false, reason: "invalid-clock" });

    // Expanded-year (>9999 and <0000) dates fail closed as invalid-clock.
    for (const expanded of [
      new Date("+010000-01-01T00:00:00Z"),
      new Date("-000001-01-01T00:00:00Z"),
    ]) {
      expect(
        issueReleaseAuthorization({
          dispatcher: "forge-release[bot]",
          integrity: sampleIntegrity,
          now: expanded,
          packageName: "@example/canary",
          repository: "example/forge",
          sourceSha,
          tag: "latest",
          ttlSeconds: 60,
          version: "0.0.2",
          workflowSha,
        })
      ).toEqual({ ok: false, reason: "invalid-clock" });
    }
  });
});

describe("runReleaseIssue with injected pack", () => {
  test("samples runtime.now() after packing completes so pack time does not eat into TTL", async () => {
    let clockMs = Date.parse("2026-12-10T12:00:00Z");
    const document = await runReleaseIssue(
      baseIssueArgs(["--release-id", "canary-0.0.2", "--ttl-seconds", "900"]),
      {
        now: () => new Date(clockMs),
        pack: () => {
          // Simulate a 2-minute pack step.
          clockMs += 120_000;
          return Promise.resolve({
            artifact: {
              integrity: sampleIntegrity,
              manifest: { name: "@example/canary", version: "0.0.2" },
            },
            ok: true,
          });
        },
      }
    );
    expect(document).toMatchObject({
      authorization: {
        // 12:02:00Z + 900s = 12:17:00Z (not 12:15:00Z).
        expiresAt: "2026-12-10T12:17:00Z",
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

describe("forge release issue offline pack integration", () => {
  let tempRoot = "";
  let pkgDir = "";
  let fakeBinDir = "";
  let fakeEnv: Record<string, string | undefined> = {};

  beforeEach(async () => {
    tempRoot = await mkdtemp(path.join(tmpdir(), "forge-release-issue-test-"));
    pkgDir = path.join(tempRoot, "pkg");
    fakeBinDir = path.join(tempRoot, "bin");
    await mkdir(pkgDir);
    await mkdir(fakeBinDir);
    await installFakeNpm(fakeBinDir);
    fakeEnv = {
      ...process.env,
      PATH: `${fakeBinDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
    };
  });

  afterEach(async () => {
    await rm(tempRoot, { force: true, recursive: true });
  });

  test("packs a disposable package via npm+tar without host npm and leaves package dir clean", async () => {
    await writeFile(
      path.join(pkgDir, "package.json"),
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
    await writeFile(path.join(pkgDir, "index.js"), "export const ok = true;\n");

    const document = await runReleaseIssue(
      [
        "issue",
        "--package-dir",
        pkgDir,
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
        env: fakeEnv,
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
    const entries = await readdir(pkgDir);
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
      path.join(pkgDir, "package.json"),
      JSON.stringify({
        files: ["index.js"],
        name: "@example/offline-pack",
        publishConfig,
        version: "1.2.3",
      })
    );
    await writeFile(path.join(pkgDir, "index.js"), "export const ok = true;\n");

    const document = await runReleaseIssue(
      [
        "issue",
        "--package-dir",
        pkgDir,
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
        env: fakeEnv,
        now: () => fixedNow,
      }
    );
    expect(document).toMatchObject({ kind: "forge-release-issue-input-error" });
  });

  test("CLI exits 0 on valid package and 2 on invalid input", async () => {
    await writeFile(
      path.join(pkgDir, "package.json"),
      JSON.stringify({
        files: ["index.js"],
        name: "@example/cli-pack",
        version: "0.1.0",
      })
    );
    await writeFile(path.join(pkgDir, "index.js"), "export const ok = true;\n");
    const cli = path.join(import.meta.dir, "../src/forge-cli.ts");

    const ok = Bun.spawnSync(
      [
        process.execPath,
        cli,
        "release",
        "issue",
        "--package-dir",
        pkgDir,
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
      { env: fakeEnv }
    );
    expect(ok.exitCode).toBe(0);
    expect(JSON.parse(ok.stdout.toString())).toMatchObject({
      kind: "forge-release-issue",
      packageName: "@example/cli-pack",
      schemaVersion: 1,
      version: "0.1.0",
    });

    const bad = Bun.spawnSync([process.execPath, cli, "release", "issue"], {
      env: fakeEnv,
    });
    expect(bad.exitCode).toBe(2);
    expect(JSON.parse(bad.stdout.toString())).toMatchObject({
      kind: "forge-release-issue-input-error",
      schemaVersion: 1,
    });
  });

  test.skipIf(!hasNpm)(
    "real npm pack --ignore-scripts skips lifecycle scripts and computes canonical integrity",
    async () => {
      await writeFile(
        path.join(pkgDir, "package.json"),
        JSON.stringify({
          files: ["index.js"],
          main: "index.js",
          name: "@example/real-npm-pack",
          publishConfig: { access: "public" },
          scripts: {
            prepack: "exit 1",
            prepare: "exit 1",
          },
          version: "1.2.3",
        })
      );
      await writeFile(
        path.join(pkgDir, "index.js"),
        "export const ok = true;\n"
      );

      const document = await runReleaseIssue(
        [
          "issue",
          "--package-dir",
          pkgDir,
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
          "real-npm-pack-1.2.3",
        ],
        {
          env: process.env,
          now: () => fixedNow,
        }
      );

      expect(document).toMatchObject({
        kind: "forge-release-issue",
        packageName: "@example/real-npm-pack",
        version: "1.2.3",
      });
    }
  );

  test("returns structured errors when mkdtemp fails, subprocess times out, or output exceeds cap", async () => {
    await writeFile(
      path.join(pkgDir, "package.json"),
      JSON.stringify({ name: "@example/bounded", version: "1.0.0" })
    );

    const unwritable = path.join(tempRoot, "missing-tmp");
    const previousTmp = process.env.TMPDIR;
    process.env.TMPDIR = unwritable;
    try {
      const mkdtempFail = await packPackageDirectory(pkgDir, fakeEnv);
      expect(mkdtempFail).toEqual({
        ok: false,
        reason: "Unable to create temporary directory",
      });
    } finally {
      if (previousTmp === undefined) {
        delete process.env.TMPDIR;
      } else {
        process.env.TMPDIR = previousTmp;
      }
    }

    const slowNpm = path.join(fakeBinDir, "npm");
    await writeFile(slowNpm, "#!/bin/sh\nsleep 5\n");
    await chmod(slowNpm, 0o755);
    const timedOut = await packPackageDirectory(pkgDir, fakeEnv, {
      timeoutMs: 50,
    });
    expect(timedOut).toEqual({ ok: false, reason: "npm pack timed out" });

    await writeFile(
      slowNpm,
      "#!/bin/sh\nhead -c 512 /dev/zero | tr '\\0' 'a'\n"
    );
    await chmod(slowNpm, 0o755);
    const capped = await packPackageDirectory(pkgDir, fakeEnv, {
      maxOutputBytes: 128,
      timeoutMs: 5000,
    });
    expect(capped).toEqual({
      ok: false,
      reason: "npm pack output exceeded limit",
    });

    expect(
      await packPackageDirectory(pkgDir, fakeEnv, { timeoutMs: 0 })
    ).toEqual({ ok: false, reason: "Invalid pack timeout" });
    expect(
      await packPackageDirectory(pkgDir, fakeEnv, {
        maxOutputBytes: Number.NaN,
      })
    ).toEqual({ ok: false, reason: "Invalid pack output limit" });

    // Even a package with many files keeps output small when --json and notices are omitted.
    await installFakeNpm(fakeBinDir);
    const largeManifest = JSON.stringify({
      name: "@example/many-files",
      version: "1.0.0",
    });
    await writeFile(path.join(pkgDir, "package.json"), largeManifest);
    const packedQuiet = await packPackageDirectory(pkgDir, fakeEnv, {
      maxOutputBytes: 128,
      timeoutMs: 5000,
    });
    expect(packedQuiet).toMatchObject({
      artifact: { manifest: { name: "@example/many-files", version: "1.0.0" } },
      ok: true,
    });

    // Rejects pack destinations without a single regular .tgz file (0, 2, or symlink).
    await writeFile(
      slowNpm,
      '#!/bin/sh\nset -eu\ndest="$4"\ntouch "$dest/a.tgz" "$dest/b.tgz"\n'
    );
    await chmod(slowNpm, 0o755);
    expect(await packPackageDirectory(pkgDir, fakeEnv)).toEqual({
      ok: false,
      reason: "npm pack did not report a usable tarball filename",
    });

    await writeFile(
      slowNpm,
      `#!/bin/sh\nset -eu\ndest="$4"\nln -s /etc/passwd "$dest/escape.tgz"\n`
    );
    await chmod(slowNpm, 0o755);
    expect(await packPackageDirectory(pkgDir, fakeEnv)).toEqual({
      ok: false,
      reason: "npm pack did not report a usable tarball filename",
    });
  });

  test.skipIf(!hasNpm)(
    "real npm pack handles many files without hitting the subprocess output cap",
    async () => {
      const filesDir = path.join(pkgDir, "icons");
      await mkdir(filesDir);
      await writeFile(
        path.join(pkgDir, "package.json"),
        JSON.stringify({
          files: ["icons"],
          name: "@example/many-files",
          version: "1.0.0",
        })
      );
      await Promise.all(
        Array.from({ length: 200 }, (_, i) =>
          writeFile(path.join(filesDir, `icon-${i}.svg`), "<svg/>\n")
        )
      );
      // Real npm pack --json on 200 files exceeds ~15 KB; with --loglevel=error it fits well under 1 KB.
      const packed = await packPackageDirectory(pkgDir, process.env, {
        maxOutputBytes: 1024,
        timeoutMs: 15_000,
      });
      expect(packed).toMatchObject({
        artifact: {
          manifest: { name: "@example/many-files", version: "1.0.0" },
        },
        ok: true,
      });
    }
  );
});

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { releaseAuthorizationDigest } from "../src/index.ts";
import type { ReleaseAuthorization } from "../src/index.ts";
import { runReleasePublishCheck } from "../src/run-release-publish-check.ts";

const tarballBytes = Buffer.from(
  "not really a tarball, but bytes all the same"
);
const integrity = `sha512-${createHash("sha512").update(tarballBytes).digest("base64")}`;
const authorization: ReleaseAuthorization = {
  expiresAt: "2026-12-04T13:00:00Z",
  integrity,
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
const digest = releaseAuthorizationDigest(authorization) ?? "";
const env = {
  FORGE_PUBLISH_ENVIRONMENT: "npm-forge",
  FORGE_SOURCE_REPOSITORY: "example/forge",
  GITHUB_REPOSITORY: "example/forge",
  GITHUB_TRIGGERING_ACTOR: "example-forge[bot]",
  GITHUB_WORKFLOW_REF:
    "example/forge/.github/workflows/npm-publish.yml@refs/heads/main",
  GITHUB_WORKFLOW_SHA: "b".repeat(40),
};
const now = () => new Date("2026-12-04T12:30:00.250Z");

let dir = "";
const file = (name: string) => path.join(dir, name);
const args = (overrides: Record<string, string> = {}) => [
  "publish-check",
  overrides.authorization ?? file("authorization.json"),
  "--digest",
  overrides.digest ?? digest,
  "--tarball",
  overrides.tarball ?? file("package.tgz"),
  "--manifest",
  overrides.manifest ?? file("package.json"),
  "--source-sha",
  overrides.sourceSha ?? "a".repeat(40),
];

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "forge-publish-check-"));
  await writeFile(file("authorization.json"), JSON.stringify(authorization));
  await writeFile(file("package.tgz"), tarballBytes);
  await writeFile(
    file("package.json"),
    JSON.stringify({ name: "@example/canary", version: "0.0.1" })
  );
  await writeFile(
    file("other.json"),
    JSON.stringify({ name: "@example/canary", version: "0.0.2" })
  );
  await writeFile(file("other.tgz"), Buffer.from("different bytes"));
});
afterAll(() => {
  dir = "";
});

describe("forge release publish-check", () => {
  test("allows the publish when the run matches the authorization", async () => {
    expect(await runReleasePublishCheck(args(), env, now)).toEqual({
      decision: "publish",
      digest,
      reasons: [],
    });
  });

  test.each([
    [{ tarball: "other.tgz" }, {}, "integrity-mismatch"],
    [{ manifest: "other.json" }, {}, "package-mismatch"],
    [{ sourceSha: "c".repeat(40) }, {}, "source-mismatch"],
    [{ digest: `sha256-${"0".repeat(64)}` }, {}, "digest-mismatch"],
    [{}, { GITHUB_TRIGGERING_ACTOR: "someone" }, "dispatcher-mismatch"],
    [{}, { GITHUB_WORKFLOW_SHA: "d".repeat(40) }, "publisher-mismatch"],
    [
      {},
      {
        GITHUB_WORKFLOW_REF:
          "example/forge/.github/workflows/other.yml@refs/heads/main",
      },
      "publisher-mismatch",
    ],
    [{}, { FORGE_PUBLISH_ENVIRONMENT: "npm" }, "publisher-mismatch"],
    [{}, { FORGE_SOURCE_REPOSITORY: "example/fork" }, "source-mismatch"],
  ] as const)(
    "refuses %o %o with %s",
    async (fileOverride, envOverride, reason) => {
      const overrides = Object.fromEntries(
        Object.entries(fileOverride).map(([key, value]) => [
          key,
          key === "tarball" || key === "manifest" ? file(value) : value,
        ])
      );
      expect(
        await runReleasePublishCheck(
          args(overrides),
          { ...env, ...envOverride },
          now
        )
      ).toMatchObject({ decision: "refuse", reasons: [reason] });
    }
  );

  test("refuses after the authorization expires", async () => {
    expect(
      await runReleasePublishCheck(
        args(),
        env,
        () => new Date("2026-12-04T13:00:00Z")
      )
    ).toMatchObject({ decision: "refuse", reasons: ["expired"] });
  });

  test.each([
    ["missing flag", ["publish-check", "a.json", "--digest", "x"]],
    [
      "repeated flag",
      [...args().slice(0, 4), "--digest", "y", ...args().slice(6)],
    ],
    ["unknown operation", ["publish", ...args().slice(1)]],
  ])("reports a usage error for a %s", async (_name, given) => {
    expect(await runReleasePublishCheck(given, env, now)).toMatchObject({
      kind: "forge-release-publish-check-input-error",
    });
  });

  test("reports missing run variables and unreadable files", async () => {
    expect(
      await runReleasePublishCheck(
        args(),
        { ...env, GITHUB_WORKFLOW_SHA: undefined },
        now
      )
    ).toMatchObject({ kind: "forge-release-publish-check-input-error" });
    expect(
      await runReleasePublishCheck(
        args({ tarball: file("missing.tgz") }),
        env,
        now
      )
    ).toMatchObject({ kind: "forge-release-publish-check-input-error" });
  });
});

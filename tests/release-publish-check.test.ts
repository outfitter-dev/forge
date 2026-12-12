import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { releaseAuthorizationDigest } from "../src/index.ts";
import type { ReleaseAuthorization } from "../src/index.ts";
import { signReleaseDigest } from "../src/release-signature.ts";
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

const keys = generateKeyPairSync("ml-dsa-65");
const stranger = generateKeyPairSync("ml-dsa-65");
let dir = "";
const file = (name: string) => path.join(dir, name);
const args = (overrides: Record<string, string> = {}) => [
  "publish-check",
  overrides.authorization ?? file("authorization.json"),
  "--digest",
  overrides.digest ?? digest,
  "--signature",
  overrides.signature ??
    signReleaseDigest(overrides.digest ?? digest, keys.privateKey),
  "--public-key",
  overrides.publicKey ?? file("forge.pub"),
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
  await writeFile(
    file("forge.pub"),
    keys.publicKey.export({ format: "pem", type: "spki" })
  );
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
  await Promise.all(
    (
      [
        ["config-tag.json", { tag: "next" }],
        ["config-registry.json", { registry: "https://example.test/" }],
        ["config-access.json", { access: "public" }],
        [
          "config-scoped.json",
          { "@example:registry": "https://example.test/" },
        ],
      ] as const
    ).map(([name, publishConfig]) =>
      writeFile(
        file(name),
        JSON.stringify({
          name: "@example/canary",
          publishConfig,
          version: "0.0.1",
        })
      )
    )
  );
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

  test("refuses a tag other than the authorized one", async () => {
    await writeFile(
      file("next.json"),
      JSON.stringify({ ...authorization, tag: "next" })
    );
    expect(
      await runReleasePublishCheck(
        args({ authorization: file("next.json") }),
        env,
        now
      )
    ).toMatchObject({ decision: "refuse", reasons: ["digest-mismatch"] });
  });

  test.each(["config-tag.json", "config-registry.json", "config-scoped.json"])(
    "refuses a manifest whose publishConfig moves the target (%s)",
    async (name) => {
      expect(
        await runReleasePublishCheck(args({ manifest: file(name) }), env, now)
      ).toMatchObject({ kind: "forge-release-publish-check-input-error" });
    }
  );

  test("allows other publishConfig settings", async () => {
    expect(
      await runReleasePublishCheck(
        args({ manifest: file("config-access.json") }),
        env,
        now
      )
    ).toMatchObject({ decision: "publish" });
  });

  test.each([
    "other/forge/.github/workflows/npm-publish.yml@refs/heads/main",
    "example/forge/.github/workflows/npm-publish.yml",
    "example/forge-fork/.github/workflows/npm-publish.yml@refs/heads/main",
  ])("treats a workflow ref from elsewhere as missing (%s)", async (ref) => {
    expect(
      await runReleasePublishCheck(
        args(),
        { ...env, GITHUB_WORKFLOW_REF: ref },
        now
      )
    ).toMatchObject({ kind: "forge-release-publish-check-input-error" });
  });

  test("refuses a digest Forge did not sign", async () => {
    expect(
      await runReleasePublishCheck(
        args({ signature: signReleaseDigest(digest, stranger.privateKey) }),
        env,
        now
      )
    ).toMatchObject({ decision: "refuse", reasons: ["signature-invalid"] });
    expect(
      await runReleasePublishCheck(
        args({ signature: "ml-dsa-65-AA==" }),
        env,
        now
      )
    ).toMatchObject({ decision: "refuse", reasons: ["signature-invalid"] });
  });

  test("keeps the evaluator's reasons and adds a bad signature to them", async () => {
    expect(
      await runReleasePublishCheck(
        args({ signature: signReleaseDigest(digest, stranger.privateKey) }),
        env,
        () => new Date("2026-12-04T13:00:00Z")
      )
    ).toMatchObject({
      decision: "refuse",
      reasons: ["expired", "signature-invalid"],
    });
  });

  test("refuses a source repository other than the publisher's own", async () => {
    const other = { ...authorization, sourceRepository: "example/parks" };
    await writeFile(file("other-source.json"), JSON.stringify(other));
    expect(
      await runReleasePublishCheck(
        args({
          authorization: file("other-source.json"),
          digest: releaseAuthorizationDigest(other) ?? "",
        }),
        { ...env, FORGE_SOURCE_REPOSITORY: "example/parks" },
        now
      )
    ).toMatchObject({ decision: "refuse", reasons: ["source-mismatch"] });
  });

  test("an unreadable public key is unusable input", async () => {
    expect(
      await runReleasePublishCheck(
        args({ publicKey: file("missing.pub") }),
        env,
        now
      )
    ).toMatchObject({ kind: "forge-release-publish-check-input-error" });
  });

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
    ["empty authorization path", ["publish-check", "", ...args().slice(2)]],
    ["empty flag value", [...args().slice(0, 3), "", ...args().slice(4)]],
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
        args(),
        { ...env, GITHUB_WORKFLOW_SHA: "" },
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

describe("forge release publish-check through the CLI", () => {
  const cli = path.join(import.meta.dir, "../src/forge-cli.ts");
  const run = (given: string[], extra: Record<string, string> = {}) =>
    Bun.spawnSync([process.execPath, cli, "release", ...given], {
      env: { ...env, ...extra, PATH: process.env.PATH ?? "" },
    });

  test("exits 0 to publish, 1 to refuse and 2 for unusable input", async () => {
    // The CLI uses the real clock, so this authorization expires an hour from now.
    const live = {
      ...authorization,
      expiresAt: `${new Date(Date.now() + 3_600_000).toISOString().slice(0, 19)}Z`,
    };
    await writeFile(file("live.json"), JSON.stringify(live));
    const liveArgs = args({
      authorization: file("live.json"),
      digest: releaseAuthorizationDigest(live) ?? "",
    });
    expect(run(liveArgs).exitCode).toBe(0);
    expect(run(liveArgs, { GITHUB_TRIGGERING_ACTOR: "someone" }).exitCode).toBe(
      1
    );
    expect(run(["publish-check"]).exitCode).toBe(2);
  });
});

describe("the npm publish workflow", () => {
  const workflow = path.join(
    import.meta.dir,
    "../.github/workflows/npm-publish.yml"
  );

  test("runs every step with pipefail so a refused check stops the publish", async () => {
    const text = await Bun.file(workflow).text();
    expect(text).toMatch(
      /^defaults:\n {2}run:\n(?: {4}#.*\n)* {4}shell: bash$/mu
    );
    expect(text).not.toMatch(/^\s+shell:(?! bash$)/mu);
  });

  test("never expands an expression inside a run script", async () => {
    const text = await Bun.file(workflow).text();
    const lines = text.split("\n");
    let inRun = false;
    let scripts = 0;
    let runIndent = 0;
    for (const line of lines) {
      const indent = line.length - line.trimStart().length;
      if (inRun && line.trim() !== "" && indent <= runIndent) {
        inRun = false;
      }
      if (inRun) {
        expect(line).not.toContain("${{");
      }
      const match = /^(?<indent>\s*)(?:- )?run: (?<script>.*)$/u.exec(line);
      if (match) {
        runIndent = (match.groups?.indent ?? "").length;
        inRun = true;
        scripts += 1;
        expect(match.groups?.script).not.toContain("${{");
      }
    }
    // Every step that runs a script was scanned, not none of them.
    expect(scripts).toBeGreaterThanOrEqual(6);
  });
});

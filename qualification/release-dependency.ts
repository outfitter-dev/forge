import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { checkReleaseDependency } from "../src/release-dependency.ts";
import {
  computeTarballIntegrity,
  issueReleaseAuthorization,
} from "../src/release-issue.ts";
import {
  abortableSleep,
  DEFAULT_NPM_REGISTRY,
} from "../src/release-reconcile.ts";
import type { ReleaseFetch } from "../src/release-reconcile.ts";

// These historical, unsigned fixture authorizations can identify bytes but
// cannot be spent. Neither a trigger nor its artifacts choose the pins.
const edge = {
  dependentDigest:
    "sha256-6555eb5aa7d75bfe592952c75d637cf5e2ab34ae61b45e9dc4dd81ce69bda3c0",
  prerequisiteDigest:
    "sha256-fb0b4f96fd0ba4df9b4c776c50716c3ec5cd8f7d22020baaec2374be22647162",
  registry: DEFAULT_NPM_REGISTRY,
};

const run = (cwd: string, ...args: string[]) => {
  const result = Bun.spawnSync(args, {
    cwd,
    env: {
      GIT_AUTHOR_DATE: "2026-12-10T00:00:00Z",
      GIT_COMMITTER_DATE: "2026-12-10T00:00:00Z",
      GIT_CONFIG_NOSYSTEM: "1",
      HOME: cwd,
      PATH: process.env.PATH ?? "",
    },
    stderr: "pipe",
    stdout: "pipe",
    timeout: 15_000,
  });
  if (result.exitCode !== 0) {
    throw new Error(
      `Fixture command failed (${args[0]}): ${result.stderr.toString().trim()}`
    );
  }
  return result.stdout.toString().trim();
};

const pack = (source: string, output: string, name: string) => {
  run(
    source,
    "npm",
    "pack",
    "--offline",
    "--ignore-scripts",
    "--pack-destination",
    output
  );
  return readFileSync(path.join(output, name));
};

const authorize = (role: "x" | "y", sourceSha: string, bytes: Uint8Array) => {
  const canary = role === "y";
  const result = issueReleaseAuthorization({
    dispatcher: "dry-run",
    environment: "dry-run",
    integrity: computeTarballIntegrity(bytes),
    now: new Date("2026-12-11T00:00:00Z"),
    packageName: canary
      ? "@outfitter/forge-publish-canary"
      : "@fixture/forge-dependent",
    releaseId: `for78-${role}`,
    repository: canary ? "outfitter-dev/forge" : "fixture/forge-dependent",
    sourceSha,
    tag: "latest",
    version: canary ? "0.0.2" : "1.0.0",
    workflowSha: sourceSha,
  });
  const expected = canary ? edge.prerequisiteDigest : edge.dependentDigest;
  if (!result.ok || result.document.digest !== expected) {
    throw new Error(
      `Unexpected ${canary ? "canary" : "consumer"} revision or tarball`
    );
  }
  return result.document.authorization;
};

const canarySha = "a4ff9462adbd9e7bcfab92f9bc9a534f2be84165";

export const prepareCanary = (directory: string) => {
  const source = path.join(directory, "canary");
  mkdirSync(source);
  for (const file of ["index.js", "package.json", "README.md"]) {
    copyFileSync(
      path.join(import.meta.dir, "../canary", file),
      path.join(source, file)
    );
    chmodSync(path.join(source, file), 0o644);
  }
  const bytes = pack(
    source,
    directory,
    "outfitter-forge-publish-canary-0.0.2.tgz"
  );
  return { authorization: authorize("y", canarySha, bytes), bytes };
};

const prepareConsumer = (directory: string) => {
  const source = path.join(directory, "app");
  mkdirSync(source);
  writeFileSync(
    path.join(source, "package.json"),
    '{"name":"@fixture/forge-dependent","version":"1.0.0","private":true,"type":"module","main":"index.js","files":["index.js"],"dependencies":{"@outfitter/forge-publish-canary":"0.0.2"}}\n'
  );
  writeFileSync(
    path.join(source, "index.js"),
    'export { canary as dependency } from "@outfitter/forge-publish-canary";\n'
  );
  // npm packs file modes. Keep the fixture bytes independent of the caller's umask.
  for (const file of ["package.json", "index.js"]) {
    chmodSync(path.join(source, file), 0o644);
  }
  run(source, "git", "init", "-q", "--initial-branch=main");
  run(source, "git", "add", "package.json", "index.js");
  run(
    source,
    "git",
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "-qm",
    "Release X"
  );
  const revision = run(source, "git", "rev-parse", "HEAD");
  const bytes = pack(source, directory, "fixture-forge-dependent-1.0.0.tgz");
  return { authorization: authorize("x", revision, bytes), bytes };
};

const verifyImport = (directory: string, x: Uint8Array, y: Uint8Array) => {
  const cwd = path.join(directory, "install");
  mkdirSync(cwd);
  writeFileSync(path.join(cwd, "package.json"), '{"private":true}\n');
  writeFileSync(path.join(cwd, "x.tgz"), x);
  writeFileSync(path.join(cwd, "y.tgz"), y);
  run(
    cwd,
    "npm",
    "install",
    "--offline",
    "--ignore-scripts",
    "--no-fund",
    "--no-audit",
    "--no-package-lock",
    "--no-save",
    "./x.tgz",
    "./y.tgz"
  );
  const loaded = run(
    cwd,
    "node",
    "--input-type=module",
    "-e",
    'import { dependency } from "@fixture/forge-dependent"; console.log(dependency)'
  );
  if (loaded !== "forge-publish-canary") {
    throw new Error("The installed consumer did not load the expected canary");
  }
  return loaded;
};

export const rehearseConsumer = async (
  transfer: { authorization: unknown; bytes: Uint8Array },
  fetch: ReleaseFetch
) => {
  const bytes = Buffer.from(transfer.bytes);
  authorize("y", canarySha, bytes);
  const directory = mkdtempSync(path.join(tmpdir(), "forge-x-"));
  try {
    const x = prepareConsumer(directory);
    const consumer = verifyImport(directory, x.bytes, bytes);
    const result = await checkReleaseDependency(
      {
        dependent: x.authorization,
        edge,
        prerequisite: transfer.authorization,
      },
      { fetch, now: Date.now, sleep: abortableSleep }
    );
    return {
      consumer,
      decision: result.decision,
      dependent: x.authorization,
      dryRun: true,
      edge,
      result,
    };
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
};

if (import.meta.main) {
  const [role, ...extra] = Bun.argv.slice(2);
  if ((role !== "y" && role !== "x") || extra.length > 0) {
    throw new Error("Expected exactly one role (y or x)");
  }
  if (role === "y") {
    const directory = mkdtempSync(path.join(tmpdir(), "forge-y-"));
    try {
      const y = prepareCanary(directory);
      writeFileSync("y.tgz", y.bytes, { flag: "wx" });
      writeFileSync("y.json", JSON.stringify(y.authorization), { flag: "wx" });
    } finally {
      rmSync(directory, { force: true, recursive: true });
    }
  } else {
    const authorization: unknown = JSON.parse(readFileSync("y.json", "utf-8"));
    const receipt = await rehearseConsumer(
      { authorization, bytes: readFileSync("y.tgz") },
      fetch
    );
    writeFileSync("edge.json", JSON.stringify(receipt), { flag: "wx" });
    process.exitCode = receipt.decision === "satisfied" ? 0 : 1;
  }
}

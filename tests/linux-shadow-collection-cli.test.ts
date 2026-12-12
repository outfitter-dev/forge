import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const cli = path.resolve(
  import.meta.dir,
  "../qualification/linux-shadow/collect.ts"
);
const revision = "a".repeat(40);
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { force: true, recursive: true });
  }
});

const inputFile = (status: unknown) => {
  const root = mkdtempSync(path.join(tmpdir(), "forge-shadow-collection-cli-"));
  roots.push(root);
  const file = path.join(root, "collection.json");
  writeFileSync(
    file,
    JSON.stringify({
      admission: {
        changedChecks: [],
        plan: {
          base: "b".repeat(40),
          checks: [],
          configDigest: "c".repeat(64),
          head: "a".repeat(40),
          identity: "d".repeat(64),
          kind: "pull-request",
          policyDigest: "e".repeat(64),
          policyRevision: "f".repeat(40),
          proposedConfigDigest: "1".repeat(64),
          repository: "outfitter-dev/forge",
          schemaVersion: 1,
          trustedConfigDigest: "2".repeat(64),
        },
        status,
        unavailableChecks: [],
      },
      artifacts: [],
      buildAfter: null,
      buildBefore: null,
      jobsAfter: [],
      jobsBefore: [],
      pipeline: null,
    })
  );
  return file;
};

const run = (status: unknown) =>
  Bun.spawnSync([process.execPath, cli, inputFile(status), revision], {
    env: {},
  });

test("accepts a literal admission status before applying downstream checks", () => {
  const child = run("ready");
  expect(child.exitCode).toBe(1);
  expect(child.stderr.toString()).not.toContain(
    "Authenticated shadow collection is malformed"
  );
});

test("rejects a coercible non-string admission status at the CLI boundary", () => {
  const child = run(["ready"]);
  expect(child.exitCode).toBe(1);
  expect(child.stdout.toString()).toBe("");
  expect(child.stderr.toString()).toContain(
    "Authenticated shadow collection is malformed"
  );
});

import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { rehearsal } from "./admission-rehearsal-fixtures.ts";

const cli = path.resolve(
  import.meta.dir,
  "../qualification/admission/rehearse.ts"
);
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { force: true, recursive: true });
  }
});

const inputFile = (value: unknown) => {
  const root = mkdtempSync(
    path.join(tmpdir(), "forge-admission-rehearsal-cli-")
  );
  roots.push(root);
  const file = path.join(root, "observation-pack.json");
  writeFileSync(file, JSON.stringify(value));
  return file;
};

const run = (value: unknown) =>
  Bun.spawnSync([process.execPath, cli, inputFile(value)], { env: {} });

test("emits a read-only execution for a structurally valid observation pack", () => {
  const child = run(rehearsal());
  expect(child.exitCode).toBe(0);
  expect(child.stderr.toString()).toBe("");
  const output: unknown = JSON.parse(child.stdout.toString());
  expect(output).toMatchObject({
    decision: {
      kind: "forge-admission-rehearsal",
      landingConfirmed: false,
      mode: "read-only",
      mutationCapability: false,
      schemaVersion: 1,
    },
    kind: "forge-admission-rehearsal-execution",
  });
});

test("rejects a malformed observation pack before rehearsal", () => {
  const child = run({ ...rehearsal(), progress: ["none"] });
  expect(child.exitCode).toBe(1);
  expect(child.stdout.toString()).toBe("");
  expect(child.stderr.toString()).toContain("Observation pack malformed");
});

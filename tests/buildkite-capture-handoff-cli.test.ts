import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const cli = path.resolve(
  import.meta.dir,
  "../src/buildkite-capture-handoff-cli.ts"
);
const jobId = "00000000-0000-4000-8000-000000000001";
const digest = "a".repeat(64);
const roots: string[] = [];

const privateRoot = () => {
  const root = mkdtempSync(path.join(tmpdir(), "forge-capture-handoff-"));
  roots.push(root);
  return root;
};

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { force: true, recursive: true });
  }
});

const run = (...args: string[]) =>
  Bun.spawnSync([process.execPath, cli, ...args]);

test("exports a protected capture and installs it for only one trusted job attempt", () => {
  const source = privateRoot();
  const destination = privateRoot();
  const attempt = path.join(source, jobId);
  mkdirSync(attempt, { mode: 0o700 });
  const recorded = { jobId, receiptSha256: digest, runnerExitCode: 17 };
  writeFileSync(path.join(attempt, "capture.json"), JSON.stringify(recorded), {
    mode: 0o600,
  });

  const exported = run("export", source, jobId);
  expect(exported.exitCode).toBe(0);
  expect(JSON.parse(exported.stdout.toString())).toEqual(recorded);
  expect(run("import", destination, jobId, digest, "17").exitCode).toBe(0);
  expect(
    statSync(path.join(destination, jobId, "capture.json")).mode % 512
  ).toBe(0o600);
  expect(run("export", destination, jobId).stdout.toString()).toBe(
    exported.stdout.toString()
  );
  expect(run("import", destination, jobId, "b".repeat(64), "0").exitCode).toBe(
    1
  );
  expect(run("export", destination, jobId).stdout.toString()).toBe(
    exported.stdout.toString()
  );
});

test("withholds imports into public or symlink roots", () => {
  const root = privateRoot();
  const parent = privateRoot();
  const alias = path.join(parent, "alias");
  symlinkSync(root, alias);
  expect(run("import", alias, jobId, digest, "0").exitCode).toBe(1);
  chmodSync(root, 0o755);
  expect(run("import", root, jobId, digest, "0").exitCode).toBe(1);
  expect(existsSync(path.join(root, jobId))).toBe(false);
});

test("malformed and unavailable captures produce no record on stdout", () => {
  const root = privateRoot();
  expect(run("import", root, jobId, "bad", "0").exitCode).toBe(1);
  expect(run("import", root, jobId, digest, "256").exitCode).toBe(1);
  expect(run("import", root, "invalid-job", digest, "0").exitCode).toBe(1);
  const exported = run("export", root, jobId);
  expect(exported.exitCode).toBe(1);
  expect(exported.stdout.toString()).toBe("");
  expect(existsSync(path.join(root, jobId))).toBe(false);
});

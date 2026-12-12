import { afterEach, expect, test } from "bun:test";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import { parseProjectConfig } from "../src/check-config.ts";
import { fixture, gitFixture, run, runCli } from "./check-fixtures.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { force: true, recursive: true });
  }
});
const project = (failingId?: string) => {
  const root = fixture();
  roots.push(root);
  writeFileSync(
    path.join(root, "forge.json"),
    JSON.stringify({
      checks: ["typecheck", "test"].map((id) => ({
        command: [
          process.execPath,
          "-e",
          `console.error("selected-${id}");process.exit(${id === failingId ? 7 : 0})`,
        ],
        id,
        requires: { arch: "x64", os: "linux", toolchains: ["bun"] },
      })),
      repository: "example/project",
      schemaVersion: 2,
    })
  );
  gitFixture(root, "add", ".");
  gitFixture(
    root,
    "-c",
    "core.hooksPath=/dev/null",
    "commit",
    "-qm",
    "two declared checks"
  );
  return root;
};

test.each(["typecheck", "test"])(
  "explicit --check %s runs only that declared argv",
  (id) => {
    const result = run(project(), ["--check", id]);
    expect(result.code).toBe(0);
    expect(result.receipt.check?.id).toBe(id);
    expect(result.stderr).toContain(`selected-${id}`);
    expect(result.stderr).not.toContain(
      `selected-${id === "test" ? "typecheck" : "test"}`
    );
    expect(result.receipt.evidence).toBe("stable");
    expect(
      JSON.parse(readFileSync(result.receipt.recording.path ?? "", "utf-8"))
    ).toEqual(result.receipt);
  }
);

test.each([
  { args: [], diagnostic: "check-selection-required" },
  { args: ["--check", "missing"], diagnostic: "check-id-not-found" },
])(
  "ambiguous or unknown selection is non-admission: %j",
  ({ args, diagnostic }) => {
    const result = run(project(), [...args]);
    expect(result.code).toBe(2);
    expect(result.receipt).toMatchObject({
      admission: "not-started",
      check: null,
      diagnostic,
      outcome: "not-run",
      sourceBefore: null,
    });
    expect(result.stderr).not.toContain("selected-");
  }
);

test.each([
  { args: ["--check"] },
  { args: ["--check", "test", "--check", "typecheck"] },
  { args: ["--check", ""] },
])("malformed selector syntax emits input error: %j", ({ args }) => {
  const result = runCli(project(), [...args]);
  expect(result.code).toBe(2);
  expect(JSON.parse(result.stdout)).toMatchObject({
    kind: "forge-check-input-error",
  });
  expect(result.stderr).not.toContain("selected-");
});

test("v1 preserves no-selector behavior and accepts its explicit matching check ID", () => {
  const root = fixture();
  roots.push(root);
  expect(run(root).code).toBe(0);
  expect(run(root, ["--check", "test"]).code).toBe(0);
  const rejected = run(root, ["--check", "missing"]);
  expect(rejected.code).toBe(2);
  expect(rejected.receipt.diagnostic).toBe("check-id-not-found");
});

test("a selected v2 command failure remains failure and runs no other declared command", () => {
  const result = run(project("test"), ["--check", "test"]);
  expect(result.code).toBe(1);
  expect(result.receipt).toMatchObject({
    check: { id: "test" },
    evidence: "stable",
    exitCode: 7,
    outcome: "failed",
  });
  expect(result.stderr).toContain("selected-test");
  expect(result.stderr).not.toContain("selected-typecheck");
});

test.each([
  { args: ["--check", "test", "--hermetic"] },
  { args: ["--hermetic", "--check", "test"] },
])(
  "v2 selection composes with hermetic mode in either flag order: %j",
  ({ args }) => {
    const root = project();
    const file = path.join(root, "forge.json");
    const config = parseProjectConfig(JSON.parse(readFileSync(file, "utf-8")));
    if (config.schemaVersion !== 2) {
      throw new Error("Missing v2 fixture");
    }
    const selected = config.checks.find((check) => check.id === "test");
    if (selected === undefined) {
      throw new Error("Missing selected fixture check");
    }
    selected.command = [
      process.execPath,
      "-e",
      'console.error(process.env.PRIVATE_TEST_VALUE ?? "scrubbed")',
    ];
    writeFileSync(file, JSON.stringify(config));
    gitFixture(root, "add", ".");
    gitFixture(
      root,
      "-c",
      "core.hooksPath=/dev/null",
      "commit",
      "-qm",
      "hermetic selection"
    );
    const result = run(root, [...args]);
    expect(result.code).toBe(0);
    expect(result.receipt.check?.id).toBe("test");
    expect(result.stderr).toContain("scrubbed");
    expect(result.stderr).not.toContain("environment-secret-marker");
    expect(result.receipt.sandbox).toMatchObject({
      isolatedTempRoot: true,
      mode: "hermetic",
      scrubbedEnv: true,
    });
  }
);

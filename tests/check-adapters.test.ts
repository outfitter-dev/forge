import { afterEach, expect, test } from "bun:test";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import { parsePlan } from "@ropes/core";

import { isRecord } from "../src/github-response.ts";
import { cli, fixture, gitFixture } from "./check-fixtures.ts";

const roots: string[] = [];
const source = path.resolve(import.meta.dir, "..");
const isStringRecord = (value: unknown): value is Record<string, string> =>
  typeof value === "object" &&
  value !== null &&
  Object.values(value).every((entry) => typeof entry === "string");
const isStringList = (value: unknown): value is string[] =>
  Array.isArray(value) &&
  value.every((entry: unknown) => typeof entry === "string");
const parsedManifest: unknown = JSON.parse(
  readFileSync(path.join(source, "package.json"), "utf-8")
);
if (
  typeof parsedManifest !== "object" ||
  parsedManifest === null ||
  !("scripts" in parsedManifest) ||
  !isStringRecord(parsedManifest.scripts) ||
  !("trustedDependencies" in parsedManifest) ||
  !isStringList(parsedManifest.trustedDependencies)
) {
  throw new TypeError("Expected the package manifest");
}
const manifest = {
  scripts: parsedManifest.scripts,
  trustedDependencies: parsedManifest.trustedDependencies,
};
afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { force: true, recursive: true });
  }
});

test("real lefthook adapter runs the declared command once without installing hooks", () => {
  const root = fixture(
    'const fs=require("fs"); const f=".git/invocations"; fs.appendFileSync(f,"ran\\n")'
  );
  roots.push(root);
  copyFileSync(
    path.join(source, "lefthook.yml"),
    path.join(root, "lefthook.yml")
  );
  writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify({ scripts: { forge: `bun ${cli}` } })
  );
  // An up-to-date tracking branch normally triggers Lefthook push filtering.
  gitFixture(root, "add", ".");
  gitFixture(
    root,
    "-c",
    "core.hooksPath=/dev/null",
    "commit",
    "-qm",
    "adapter"
  );
  const branch = gitFixture(root, "branch", "--show-current");
  gitFixture(root, "remote", "add", "origin", path.join(root, "unused-remote"));
  gitFixture(root, "update-ref", `refs/remotes/origin/${branch}`, "HEAD");
  gitFixture(root, "config", `branch.${branch}.remote`, "origin");
  gitFixture(root, "config", `branch.${branch}.merge`, `refs/heads/${branch}`);
  const result = Bun.spawnSync(
    [
      path.join(source, "node_modules/.bin/lefthook"),
      "run",
      "pre-push",
      "--no-auto-install",
      "--force",
    ],
    { cwd: root, env: { PATH: process.env.PATH } }
  );
  expect(result.exitCode).toBe(0);
  expect(readFileSync(path.join(root, ".git/invocations"), "utf-8")).toBe(
    "ran\n"
  );
  expect(existsSync(path.join(root, ".git/hooks/pre-push"))).toBe(false);
  expect(manifest.scripts["check:hook"]).toBe(
    "lefthook run pre-push --no-auto-install --force"
  );
});

test("package and the Buildkite check invoke the same CLI while retaining evaluator qualification", () => {
  expect(manifest.scripts.forge).toBe("bun src/forge-cli.ts");
  const step = readFileSync(path.join(source, "docs/gate-service.md"), "utf-8");
  expect(step).toContain(
    "bun install --frozen-lockfile && bun run forge check && bun test tests/cli.test.ts"
  );
  const workflow: unknown = Bun.YAML.parse(
    readFileSync(path.join(source, ".github/workflows/ci.yml"), "utf-8")
  );
  if (
    !isRecord(workflow) ||
    !isRecord(workflow.jobs) ||
    !isRecord(workflow.jobs["fork-check"]) ||
    typeof workflow.jobs["fork-check"].if !== "string"
  ) {
    throw new TypeError("Expected the fork-check workflow");
  }
  const forkCheck = workflow.jobs["fork-check"];
  expect(workflow.jobs.check).toBeUndefined();
  expect(forkCheck.if).toContain(
    "github.event.pull_request.head.repo.full_name != github.repository"
  );
  expect(
    Array.isArray(forkCheck.steps) &&
      forkCheck.steps.some(
        (candidate: unknown) =>
          isRecord(candidate) && candidate.run === "bun run forge check"
      )
  ).toBe(true);
  const root = fixture();
  roots.push(root);
  writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify({ scripts: { forge: `bun ${cli}` } })
  );
  const child = Bun.spawnSync([process.execPath, "run", "forge", "check"], {
    cwd: root,
    env: { PATH: process.env.PATH },
  });
  expect(child.exitCode).toBe(0);
  expect(JSON.parse(child.stdout.toString())).toMatchObject({
    kind: "forge-check",
    outcome: "passed",
  });
});

test("Markdown advice stays an advisory Actions job", () => {
  const workflow: unknown = Bun.YAML.parse(
    readFileSync(path.join(source, ".github/workflows/ci.yml"), "utf-8")
  );
  expect(manifest.scripts.check).not.toContain("ropes");
  const blocking = manifest.scripts["rope:check"]?.split(" ") ?? [];
  expect(blocking.slice(0, 2)).toEqual(["bash", "scripts/rope-check.sh"]);
  expect(blocking.filter((entry) => /\.md$|^docs\b|^\.$/u.test(entry))).toEqual(
    []
  );
  expect(manifest.scripts["ropes:markdown"]).toBe("rope check --strict");
  expect(manifest.scripts["ropes:markdown:report"]).toBe(
    "bun src/ropes-markdown-report.ts"
  );
  if (
    !isRecord(workflow) ||
    !isRecord(workflow.jobs) ||
    !isRecord(workflow.jobs["ropes-markdown"])
  ) {
    throw new TypeError("Expected the Ropes Markdown workflow");
  }
  const markdown = workflow.jobs["ropes-markdown"];
  expect(markdown["continue-on-error"]).toBe(true);
  expect(markdown.needs).toBeUndefined();
  expect(
    Array.isArray(markdown.steps) &&
      markdown.steps.some(
        (step: unknown) =>
          isRecord(step) &&
          step["continue-on-error"] === true &&
          step.id === "markdown" &&
          step.run === "bun run ropes:markdown:report"
      )
  ).toBe(true);
});

test("Ropes keeps local link checks on the dated session closeout", () => {
  const closeout = "docs/session-closeout.md";
  const result = Bun.spawnSync(
    [
      process.execPath,
      path.join(source, "node_modules/.bin/rope"),
      "explain",
      "README.md",
      closeout,
      "--json",
    ],
    { cwd: source, env: { PATH: process.env.PATH } }
  );
  if (result.exitCode !== 0) {
    throw new Error(result.stderr.toString());
  }
  const raw: unknown = JSON.parse(result.stdout.toString());
  const parsed = parsePlan(raw);
  expect(parsed.ok).toBe(true);
  if (!parsed.ok) {
    throw new Error(JSON.stringify(parsed.error));
  }
  expect(
    parsed.value.paths.map((entry) => ({
      path: entry.path,
      steps: entry.steps.map((step) => step.adapter),
    }))
  ).toEqual([
    {
      path: "README.md",
      steps: ["rumdl", "lychee", "rigging", "bun-fmt"],
    },
    { path: closeout, steps: ["lychee", "rigging", "bun-fmt"] },
  ]);
  const closeoutEntry = parsed.value.paths.find(
    (entry) => entry.path === closeout
  );
  expect(
    closeoutEntry?.policy.some(
      (entry) =>
        entry.key === "markdown.enabled" &&
        entry.source.kind === "file" &&
        entry.source.key === "overrides.0.markdown.enabled" &&
        entry.value === false
    )
  ).toBe(true);
});

test("explicit empty dependency trust blocks hook-install lifecycle in offline local packages", () => {
  expect(manifest.trustedDependencies).toEqual([]);
  for (const trust of [[], ["lefthook"]]) {
    const root = fixture();
    roots.push(root);
    const dependency = path.join(root, "dependency");
    mkdirSync(dependency);
    writeFileSync(
      path.join(dependency, "package.json"),
      JSON.stringify({
        name: "lefthook",
        scripts: { postinstall: "bun install-hook.js" },
        version: "2.2.2",
      })
    );
    writeFileSync(
      path.join(dependency, "install-hook.js"),
      'require("fs").writeFileSync(process.env.INIT_CWD+"/.git/hooks/pre-push", "fixture-hook")'
    );
    writeFileSync(
      path.join(root, "package.json"),
      JSON.stringify({
        dependencies: { lefthook: "file:./dependency" },
        trustedDependencies: trust,
      })
    );
    const result = Bun.spawnSync([process.execPath, "install"], {
      cwd: root,
      env: { PATH: process.env.PATH },
    });
    expect(result.exitCode).toBe(0);
    expect(existsSync(path.join(root, ".git/hooks/pre-push"))).toBe(
      trust.length > 0
    );
    // No fixture hook is executable; no subsequent Git operation runs it.
    expect(gitFixture(root, "rev-parse", "--is-inside-work-tree")).toBe("true");
  }
});

test.each([
  [],
  ["wrong"],
  ["check", "--config"],
  ["check", "--other", "x"],
  ["check", "--base", "a", "--base", "b"],
])(
  "invalid arguments produce a distinct input-error frame: %p",
  (...args: string[]) => {
    const child = Bun.spawnSync([process.execPath, cli, ...args], { env: {} });
    expect(child.exitCode).toBe(2);
    expect(JSON.parse(child.stdout.toString())).toMatchObject({
      kind: "forge-check-input-error",
      schemaVersion: 1,
    });
  }
);

test("the blocking Ropes check plans the shipped canary, workflows and root configs", () => {
  const selected = (manifest.scripts["rope:check"] ?? "").split(" ").slice(2);
  const representative = [
    "canary/index.js",
    ".github/workflows/ci.yml",
    "climb.toml",
    "lefthook.yml",
  ];
  for (const file of representative) {
    expect(
      selected.some((entry) => file === entry || file.startsWith(`${entry}/`))
    ).toBe(true);
  }
  const explained = Bun.spawnSync(
    ["bunx", "--no-install", "rope", "explain", "--json", ...representative],
    { cwd: source }
  );
  expect(explained.exitCode).toBe(0);
  const raw: unknown = JSON.parse(explained.stdout.toString());
  const parsed = parsePlan(raw);
  expect(parsed.ok).toBe(true);
  if (!parsed.ok) {
    throw new Error(JSON.stringify(parsed.error));
  }
  const planned = new Set<string>();
  for (const batch of parsed.value.batches) {
    for (const entry of batch.paths) {
      planned.add(entry);
    }
  }
  expect([...planned].toSorted()).toEqual(representative.toSorted());
});

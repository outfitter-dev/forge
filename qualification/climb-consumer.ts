import { deepStrictEqual, equal, ok } from "node:assert/strict";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { createFixture } from "./climb-fixture.ts";
import { verifyRuntime, verifySource } from "./climb-source.ts";

const [directory, revision] = process.argv.slice(2);
if (directory === undefined || revision === undefined) {
  throw new Error(
    "Usage: bun qualification/climb-consumer.ts <clean-climb-source> <full-commit>"
  );
}
const source = verifySource(directory, revision);
const runtime = verifyRuntime(source.source, Bun.version);
const entry = Bun.resolveSync("@outfitter/climb/worktrees", source.source);
equal(entry, source.library);
const library: unknown = await import(pathToFileURL(entry).href);
type CreateMemberWorktree = (
  input: { name: string; on?: string; repo: string },
  context: { cwd: string; env: Record<string, string | undefined> }
) => Promise<unknown>;
const isCreateMemberWorktree = (
  value: unknown
): value is CreateMemberWorktree => typeof value === "function";
if (
  typeof library !== "object" ||
  library === null ||
  !("createMemberWorktree" in library) ||
  !isCreateMemberWorktree(library.createMemberWorktree)
) {
  throw new Error("Pinned Climb library has no createMemberWorktree operation");
}
const create = library.createMemberWorktree;

const codeOf = (error: unknown): string => {
  if (
    error instanceof Error &&
    "code" in error &&
    typeof error.code === "string"
  ) {
    return error.code;
  }
  throw error;
};

const preserve = (fixture: ReturnType<typeof createFixture>) => {
  const { home, primary, sibling, git } = fixture;
  const index = fixture.bytes(home, ".git/index");
  const homeEdit = fixture.bytes(home, "base.txt");
  const catalog = fixture.bytes(home, "repos.json");
  const primaryBase = fixture.bytes(primary, "base.txt");
  const siblingBase = fixture.bytes(sibling, "base.txt");
  const primaryMain = git(primary, "rev-parse", "main");
  const primaryHead = git(primary, "rev-parse", "HEAD");
  const primaryBranch = git(primary, "branch", "--show-current");
  const homeBranch = git(home, "branch", "--show-current");
  const siblingHead = git(sibling, "rev-parse", "HEAD");
  return () => {
    deepStrictEqual(fixture.bytes(home, ".git/index"), index);
    deepStrictEqual(fixture.bytes(home, "base.txt"), homeEdit);
    deepStrictEqual(fixture.bytes(home, "repos.json"), catalog);
    deepStrictEqual(fixture.bytes(primary, "base.txt"), primaryBase);
    deepStrictEqual(fixture.bytes(sibling, "base.txt"), siblingBase);
    equal(git(home, "branch", "--show-current"), homeBranch);
    equal(fixture.bytes(primary, "unsaved.txt").toString(), "primary work\n");
    equal(fixture.bytes(sibling, "unsaved.txt").toString(), "sibling work\n");
    equal(git(primary, "rev-parse", "main"), primaryMain);
    equal(git(primary, "rev-parse", "HEAD"), primaryHead);
    equal(git(primary, "branch", "--show-current"), primaryBranch);
    equal(git(sibling, "rev-parse", "HEAD"), siblingHead);
    equal(existsSync(path.join(home, ".jj")), false);
  };
};

const configureFixture = (
  fixture: ReturnType<typeof createFixture>,
  scenario: string,
  destination: string
) => {
  const { git, home, primary } = fixture;
  if (scenario === "missing-primary") {
    git(home, "config", "--unset", "climb.member-member.primary");
  }
  if (scenario === "invalid-primary") {
    git(home, "config", "climb.member-member.primary", "relative/path");
  }
  if (scenario === "wrong-origin") {
    git(
      primary,
      "remote",
      "set-url",
      "origin",
      "https://github.com/other/member.git"
    );
  }
  if (scenario === "occupied") {
    mkdirSync(destination, { recursive: true });
    fixture.write(destination, "keep.txt", "existing checkout contents\n");
  }
};

const cases = [
  "success",
  "missing-primary",
  "invalid-primary",
  "wrong-origin",
  "occupied",
  "trunk",
  "unknown-base",
];
const qualifyCase = async (scenario: string) => {
  using fixture = createFixture();
  const { env, git, home, primary } = fixture;
  const verifyPreserved = preserve(fixture);
  const destination = path.join(home, ".repos/member");
  const name = scenario === "trunk" ? "main" : "task";
  const on = scenario === "unknown-base" ? "missing-branch" : undefined;
  configureFixture(fixture, scenario, destination);
  let libraryCode = "ok";
  let outcome: unknown;
  try {
    outcome = await create(
      { name, repo: "member", ...(on === undefined ? {} : { on }) },
      { cwd: home, env }
    );
  } catch (error) {
    libraryCode = codeOf(error);
  }
  if (scenario === "success") {
    equal(libraryCode, "ok");
  }
  const cli = Bun.spawnSync(
    [
      process.execPath,
      source.cli,
      "new",
      name,
      "--repo",
      "member",
      "--worktree",
      ...(on === undefined ? [] : ["--on", on]),
      "--json",
    ],
    { cwd: home, env }
  );
  // A successful direct call occupies the slot. A second call must preserve it.
  const printed: unknown = JSON.parse(
    cli.exitCode === 0 ? cli.stdout.toString() : cli.stderr.toString()
  );
  ok(cli.exitCode !== 0);
  ok(typeof printed === "object" && printed !== null && "ok" in printed);
  if (scenario === "success") {
    equal(libraryCode, "ok");
    ok(typeof outcome === "object" && outcome !== null && "data" in outcome);
    deepStrictEqual(outcome.data, {
      branch: "task",
      conflicts: [],
      document: ".climb/pr/task.md",
      parent: null,
      trunk: "main",
      worktree: destination,
    });
    equal(printed.ok, false);
    equal(git(destination, "branch", "--show-current"), "task");
    equal(
      git(
        destination,
        "rev-parse",
        "--path-format=absolute",
        "--git-common-dir"
      ),
      path.join(primary, ".git")
    );
    equal(existsSync(path.join(destination, "node_modules")), false);
    using cliFixture = createFixture();
    const verifyCliPreserved = preserve(cliFixture);
    const cliSuccess = Bun.spawnSync(
      [
        process.execPath,
        source.cli,
        "new",
        "task",
        "--repo",
        "member",
        "--worktree",
        "--json",
      ],
      { cwd: cliFixture.home, env: cliFixture.env }
    );
    equal(cliSuccess.exitCode, 0, cliSuccess.stderr.toString());
    const success: unknown = JSON.parse(cliSuccess.stdout.toString());
    ok(typeof success === "object" && success !== null && "data" in success);
    deepStrictEqual(success.data, {
      ...outcome.data,
      worktree: path.join(cliFixture.home, ".repos/member"),
    });
    verifyCliPreserved();
    equal(
      cliFixture.git(
        path.join(cliFixture.home, ".repos/member"),
        "rev-parse",
        "--path-format=absolute",
        "--git-common-dir"
      ),
      path.join(cliFixture.primary, ".git")
    );
  } else {
    equal(printed.ok, false);
    ok(
      "error" in printed &&
        typeof printed.error === "object" &&
        printed.error !== null &&
        "code" in printed.error
    );
    equal(printed.error.code, libraryCode);
    ok(libraryCode !== "ok");
    equal(existsSync(path.join(destination, ".git")), false);
  }
  verifyPreserved();
  if (scenario === "occupied") {
    equal(
      fixture.bytes(destination, "keep.txt").toString(),
      "existing checkout contents\n"
    );
  }
  return {
    case: scenario,
    cliExitCode: scenario === "success" ? 0 : cli.exitCode,
    libraryCode,
  };
};
const outcomes = [];
for (const scenario of cases) {
  try {
    // oxlint-disable-next-line no-await-in-loop -- bound child process load and finish cleanup before the next fixture
    outcomes.push(await qualifyCase(scenario));
  } catch (error) {
    throw new Error(`Climb qualification case failed: ${scenario}`, {
      cause: error,
    });
  }
}
verifySource(source.source, source.revision);
console.log(
  JSON.stringify({
    climb: source.revision,
    outcomes,
    proof: "direct-library-and-cli-refusals",
    runtime,
    schemaVersion: 1,
  })
);

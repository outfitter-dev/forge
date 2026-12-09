import { afterEach, expect, test } from "bun:test";
import { symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

import {
  cleanupVerifyTrustedInstall,
  commitAll,
  failed,
  fixture,
  git,
  origin,
  repository,
  run,
  usage,
  verified,
  verifiedAt,
  verify,
  write,
} from "./verify-trusted-install-fixtures.ts";

afterEach(cleanupVerifyTrustedInstall);
test("a clean install at the pinned commit with the pinned Bun verifies", () => {
  expect(verify(fixture())).toEqual(verified);
});

test("a dangling link preserves tabs and newlines in its name and target", () => {
  const fx = fixture();
  symlinkSync("absent\tname\n\n", path.join(fx.install, "link\tname\n"));
  const commit = commitAll(fx);
  expect(verify(fx, { commit })).toEqual(verifiedAt(commit));
});

test.each(["exit 1", "printf different"])(
  "link reader %s stops verification",
  (command) => {
    const fx = fixture();
    const reader = path.join(fx.bin, "readlink");
    writeFileSync(reader, `#!/bin/sh\n${command}\n`, { mode: 0o755 });
    expect(verify(fx)).toEqual(failed("tree"));
  }
);

test("the origin URL may omit the .git suffix", () => {
  const fx = fixture();
  git(fx.install, "remote", "set-url", "origin", origin.slice(0, -4));
  expect(verify(fx)).toEqual(verified);
});

test("the install's own status.showUntrackedFiles setting does not fail a clean install", () => {
  const fx = fixture();
  git(fx.install, "config", "status.showUntrackedFiles", "no");
  expect(verify(fx)).toEqual(verified);
});

test("a doubled slash inside the install path is not a usage error", () => {
  const fx = fixture();
  const install = fx.install.replace("/install", "//install");
  expect(verify(fx, { install })).toEqual(verified);
});

test("an install below a symlinked directory verifies", () => {
  const fx = fixture();
  symlinkSync(fx.root, path.join(fx.root, "alias"));
  const install = path.join(fx.root, "alias/install");
  expect(verify(fx, { install })).toEqual(verified);
});

test("a linked work tree, whose .git is a file, verifies", () => {
  const fx = fixture();
  const install = path.join(fx.root, "linked");
  git(fx.install, "worktree", "add", "-q", "--detach", install, "HEAD");
  expect(verify(fx, { install })).toEqual(verified);
});

test("INSTALL, REPOSITORY and COMMIT in the caller's environment are not arguments", () => {
  const env = {
    COMMIT: "0".repeat(40),
    INSTALL: "/opt/other",
    REPOSITORY: "acme/other",
  };
  expect(verify(fixture(), { env })).toEqual(verified);
});

test("nothing a Bun writes to stderr reaches the caller", () => {
  const env = { TEST_BUN_STDERR: "noise from bun" };
  expect(verify(fixture(), { env })).toEqual(verified);
});

test("a .bun-version with a carriage return is read as bootstrap reads it", () => {
  const fx = fixture();
  write(fx, ".bun-version", "1.4.4\r\n");
  const commit = commitAll(fx);
  expect(verify(fx, { commit })).toEqual(verifiedAt(commit));
});

test("a NUL byte in .bun-version is dropped without a shell warning", () => {
  const fx = fixture();
  write(fx, ".bun-version", "1.4.4\0\n");
  const commit = commitAll(fx);
  expect(verify(fx, { commit })).toEqual(verifiedAt(commit));
});

const pinned = "0123456789abcdef0123456789abcdef01234567";
const flags = (overrides: Record<string, string> = {}) =>
  Object.entries({
    "--commit": pinned,
    "--install": "/opt/forge",
    "--repository": repository,
    ...overrides,
  }).flat();
const without = (flag: string) => flags().toSpliced(flags().indexOf(flag), 2);
const required = "--install, --repository and --commit are all required.";
const badInstall =
  "--install must be an absolute path with one leading slash, no trailing slash and no . or .. component.";
const badCommit = "--commit must be 40 lowercase hexadecimal characters.";
const badRepository =
  "--repository must be owner/name in letters, digits, hyphens, underscores and dots, with no .git suffix.";
const usageErrors: [string, string[], string][] = [
  ["no arguments", [], required],
  ["a missing --install", without("--install"), required],
  ["a missing --repository", without("--repository"), required],
  ["a missing --commit", without("--commit"), required],
  [
    "a repeated --install",
    [...flags(), "--install", "/opt/other"],
    "--install was given more than once.",
  ],
  [
    "a repeated --repository",
    [...flags(), "--repository", repository],
    "--repository was given more than once.",
  ],
  [
    "a repeated --commit",
    [...flags(), "--commit", pinned],
    "--commit was given more than once.",
  ],
  ["an unknown flag", [...flags(), "--force", "yes"], "unknown argument."],
  ["a positional argument", ["/opt/forge", ...flags()], "unknown argument."],
  [
    "a flag joined to its value",
    ["--install=/opt/forge", ...without("--install")],
    "unknown argument.",
  ],
  [
    "a flag with no value",
    [...without("--install"), "--install"],
    "--install needs a value.",
  ],
  [
    "a value that starts with --",
    flags({ "--repository": "--commit" }),
    "--repository needs a value.",
  ],
  ["a relative install path", flags({ "--install": "opt/forge" }), badInstall],
  ["an empty install path", flags({ "--install": "" }), badInstall],
  [
    "an install path with two leading slashes",
    flags({ "--install": "//opt/forge" }),
    badInstall,
  ],
  [
    "an install path with a trailing slash",
    flags({ "--install": "/opt/forge/" }),
    badInstall,
  ],
  [
    "an install path with a .. component",
    flags({ "--install": "/opt/forge/../other" }),
    badInstall,
  ],
  [
    "an install path with a . component",
    flags({ "--install": "/opt/forge/." }),
    badInstall,
  ],
  [
    "an uppercase commit",
    flags({ "--commit": pinned.toUpperCase() }),
    badCommit,
  ],
  ["a short commit", flags({ "--commit": pinned.slice(1) }), badCommit],
  ["a long commit", flags({ "--commit": `${pinned}0` }), badCommit],
  [
    "a commit followed by a newline",
    flags({ "--commit": `${pinned}\n` }),
    badCommit,
  ],
  [
    "a repository without an owner",
    flags({ "--repository": "forge" }),
    badRepository,
  ],
  [
    "a repository with three parts",
    flags({ "--repository": "acme/forge/extra" }),
    badRepository,
  ],
  [
    "a repository with a character GitHub does not allow",
    flags({ "--repository": "acme/for ge" }),
    badRepository,
  ],
  [
    "a repository with a .. part",
    flags({ "--repository": "acme/.." }),
    badRepository,
  ],
  [
    "a repository with a . part",
    flags({ "--repository": "acme/." }),
    badRepository,
  ],
  [
    "a repository name with a .git suffix",
    flags({ "--repository": `${repository}.git` }),
    badRepository,
  ],
];

test.each(usageErrors)("%s is a usage error", (_title, args, reason) => {
  expect(run(args, { PATH: "/usr/bin:/bin" })).toEqual({
    exitCode: 2,
    stderr: `Error: ${reason}\n${usage}\n`,
    stdout: "",
  });
});

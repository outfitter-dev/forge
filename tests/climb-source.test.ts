import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { verifySource } from "../qualification/climb-source.ts";

test("Climb qualification requires its exact clean source revision and repository", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "forge-climb-source-"));
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", directory, ...args], {
      encoding: "utf-8",
      env: {
        GIT_AUTHOR_EMAIL: "fixture@example.invalid",
        GIT_AUTHOR_NAME: "Fixture",
        GIT_COMMITTER_EMAIL: "fixture@example.invalid",
        GIT_COMMITTER_NAME: "Fixture",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        PATH: process.env.PATH,
      },
    }).trim();
  try {
    git("init", "-q");
    writeFileSync(path.join(directory, "base.txt"), "base\n");
    writeFileSync(
      path.join(directory, "package.json"),
      JSON.stringify({
        exports: { "./worktrees": { bun: "./src/worktree-library.ts" } },
      })
    );
    git("add", "base.txt", "package.json");
    git("-c", "core.hooksPath=/dev/null", "commit", "-qm", "base");
    git(
      "remote",
      "add",
      "origin",
      "https://github.com/outfitter-dev/climb.git"
    );
    const revision = git("rev-parse", "HEAD");
    expect(verifySource(directory, revision).revision).toBe(revision);
    expect(() => verifySource(directory, revision.slice(0, 8))).toThrow(
      "complete"
    );
    expect(() => verifySource(directory, "0".repeat(40))).toThrow(
      "pinned revision"
    );
    for (const origin of [
      "https://github.com/outfitter-dev/climb",
      "git@github.com:outfitter-dev/climb.git",
      "ssh://git@github.com/outfitter-dev/climb",
    ]) {
      git("remote", "set-url", "origin", origin);
      expect(verifySource(directory, revision).revision).toBe(revision);
    }
    git("remote", "set-url", "origin", "https://github.com/other/climb.git");
    expect(() => verifySource(directory, revision)).toThrow("origin");
    git(
      "remote",
      "set-url",
      "origin",
      "https://github.com/outfitter-dev/climb.git"
    );
    git("update-index", "--assume-unchanged", "base.txt");
    expect(() => verifySource(directory, revision)).toThrow("clean checkout");
    git("update-index", "--no-assume-unchanged", "base.txt");
    writeFileSync(path.join(directory, "base.txt"), "changed\n");
    expect(() => verifySource(directory, revision)).toThrow("clean checkout");
    git("add", "base.txt");
    git("-c", "core.hooksPath=/dev/null", "commit", "-qm", "replacement");
    const replacement = git("rev-parse", "HEAD");
    git("replace", revision, replacement);
    git("reset", "--hard", revision);
    expect(() => verifySource(directory, revision)).toThrow("clean checkout");
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});

import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";

export const verifySource = (directory: string, revision: string) => {
  if (!/^[a-f0-9]{40}$/u.test(revision)) {
    throw new Error("Climb revision must be a complete Git commit ID");
  }
  const source = realpathSync(directory);
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      ["--no-optional-locks", "--no-replace-objects", "-C", source, ...args],
      {
        encoding: "utf-8",
        env: {
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_NOSYSTEM: "1",
          PATH: process.env.PATH,
        },
      }
    ).trim();
  const flagged = git("ls-files", "-v", "-z")
    .split("\0")
    .some((entry) => /^[a-zS] /u.test(entry));
  if (
    flagged ||
    realpathSync(git("rev-parse", "--show-toplevel")) !== source ||
    git("rev-parse", "HEAD") !== revision ||
    git("status", "--porcelain", "--untracked-files=normal") !== ""
  ) {
    throw new Error(
      "Climb source must be a clean checkout at the pinned revision"
    );
  }
  const origin = git("remote", "get-url", "origin");
  if (
    !/^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)outfitter-dev\/climb(?:\.git)?\/?$/iu.test(
      origin
    )
  ) {
    throw new Error(
      "Climb source origin differs from the qualified repository"
    );
  }
  const manifest: unknown = JSON.parse(
    readFileSync(path.join(source, "package.json"), "utf-8")
  );
  if (
    typeof manifest !== "object" ||
    manifest === null ||
    !("exports" in manifest) ||
    typeof manifest.exports !== "object" ||
    manifest.exports === null ||
    !("./worktrees" in manifest.exports)
  ) {
    throw new Error("Climb has no public worktrees library export");
  }
  const worktrees = manifest.exports["./worktrees"];
  if (
    typeof worktrees !== "object" ||
    worktrees === null ||
    !("bun" in worktrees) ||
    worktrees.bun !== "./src/worktree-library.ts"
  ) {
    throw new Error("Climb has no qualified Bun worktrees library entry");
  }
  return {
    cli: path.join(source, "src/cli.ts"),
    library: path.join(source, "src/worktree-library.ts"),
    revision,
    source,
  };
};

/** A recorded proof is bound to both source and its actual execution tools. */
export const verifyRuntime = (source: string, bun: string) => {
  const expectedBun = readFileSync(
    path.join(source, ".bun-version"),
    "utf-8"
  ).trim();
  const jj = readFileSync(path.join(source, ".jj-version"), "utf-8").trim();
  if (
    bun !== expectedBun ||
    execFileSync("jj", ["--version"], { encoding: "utf-8" }).trim() !==
      `jj ${jj}`
  ) {
    throw new Error("Use the Climb checkout's pinned Bun and jj runtimes");
  }
  return { bun, jj };
};

import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readlinkSync } from "node:fs";
import path from "node:path";

import { digest } from "./check-config.ts";
import type { CheckSource } from "./check-types.ts";

export const git = (
  root: string,
  args: string[],
  toolPath?: string,
  launcher?: string
): string => {
  const controlled =
    toolPath === undefined
      ? []
      : ["--no-replace-objects", "-c", "core.fsmonitor=false"];
  const command = [
    launcher === undefined ? "git" : "/usr/bin/git",
    "--no-optional-locks",
    ...controlled,
    ...(launcher === undefined ? [] : ["-c", `safe.directory=${root}`]),
    ...args,
  ];
  const result = Bun.spawnSync(
    launcher === undefined ? command : [launcher, ...command],
    {
      cwd: root,
      env: {
        ...(toolPath === undefined ? {} : { GIT_CONFIG_GLOBAL: "/dev/null" }),
        GIT_CONFIG_NOSYSTEM: "1",
        PATH: toolPath ?? process.env.PATH,
      },
      stderr: "pipe",
    }
  );
  if (result.exitCode !== 0) {
    throw new Error("Source observation unavailable");
  }
  return result.stdout.toString();
};

const isMissingFile = (error: unknown): boolean =>
  typeof error === "object" &&
  error !== null &&
  "code" in error &&
  error.code === "ENOENT";

const OBJECT_ID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
const validObjectId = (value: string | undefined): value is string =>
  value !== undefined && OBJECT_ID.test(value);

/** Hash bytes and mode of current files, including staged/deleted/untracked changes. */
export const observeSource = (
  root: string,
  base: string | null,
  toolPath?: string,
  launcher?: string
): CheckSource => {
  const query = (args: string[]) => git(root, args, toolPath, launcher);
  const revisions = query(["rev-parse", "HEAD^{commit}", "HEAD^{tree}", "--"])
    .trim()
    .split("\n");
  const [head, tree, marker] = revisions;
  if (
    revisions.length !== 3 ||
    marker !== "--" ||
    !validObjectId(head) ||
    !validObjectId(tree)
  ) {
    throw new Error("Source observation unavailable");
  }
  const taggedStage = query(["ls-files", "-v", "--stage", "-z"]);
  const rawEntries = taggedStage.split("\0").filter(Boolean);
  const stageEntries: string[] = [];
  const tracked: string[] = [];
  for (const entry of rawEntries) {
    // Git status can hide working-tree changes for these index flags.
    if (/^[a-zS] /u.test(entry)) {
      throw new Error("Flagged index coverage unavailable");
    }
    if (entry.length < 3 || entry[1] !== " ") {
      throw new Error("Source observation unavailable");
    }
    const stageEntry = entry.slice(2);
    // Submodule contents are outside this initial coverage contract.
    if (stageEntry.startsWith("160000 ")) {
      throw new Error("Submodule coverage unavailable");
    }
    const tab = stageEntry.indexOf("\t");
    if (tab === -1) {
      throw new Error("Source observation unavailable");
    }
    stageEntries.push(stageEntry);
    tracked.push(stageEntry.slice(tab + 1));
  }
  const index = stageEntries.length === 0 ? "" : `${stageEntries.join("\0")}\0`;
  const untracked = query(["ls-files", "--others", "--exclude-standard", "-z"])
    .split("\0")
    .filter(Boolean);
  const hash = createHash("sha256");
  for (const name of [...new Set([...tracked, ...untracked])].toSorted()) {
    const file = path.join(root, name);
    hash.update(JSON.stringify(name));
    try {
      const stat = lstatSync(file);
      if (stat.isSymbolicLink()) {
        hash.update(JSON.stringify(["symlink", readlinkSync(file)]));
      } else if (stat.isFile()) {
        hash.update(JSON.stringify(["file", stat.mode.toString(8)]));
        hash.update(digest(readFileSync(file)));
      } else {
        throw new Error("Unsupported source entry");
      }
    } catch (error) {
      if (!isMissingFile(error)) {
        throw error;
      }
      hash.update("missing");
    }
  }
  return {
    base,
    coverage: "tracked-and-nonignored-untracked",
    dirty:
      query(["status", "--porcelain=v1", "--untracked-files=normal"]).length >
      0,
    head,
    indexDigest: digest(index),
    mergeBase: base === null ? null : query(["merge-base", head, base]).trim(),
    tree,
    untracked: untracked.length,
    worktreeDigest: hash.digest("hex"),
  };
};

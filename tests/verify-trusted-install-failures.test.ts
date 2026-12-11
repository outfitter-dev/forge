import { expect, test } from "bun:test";
import {
  chmodSync,
  cpSync,
  lutimesSync,
  mkdirSync,
  rmSync,
  symlinkSync,
  utimesSync,
} from "node:fs";
import path from "node:path";

import {
  callerHome,
  executable,
  failed,
  git,
  hideEdit,
  mkfifo,
  origin,
  original,
  repository,
  sameSize,
  source,
  template,
  verifyAsync,
  withFixture,
  write,
} from "./verify-trusted-install-fixtures.ts";
import type {
  Failure,
  Fixture,
  Overrides,
} from "./verify-trusted-install-fixtures.ts";

const pinned = "a".repeat(40);
const secret = "s3cr3t-t0ken";
const other = "https://github.com/acme/other.git";
const failingInstalls: [string, Failure, (fx: Fixture) => Overrides][] = [
  // 1. The install path.
  [
    "a missing install path",
    "path",
    (fx) => ({ install: path.join(fx.root, "absent") }),
  ],
  [
    "an install path that is a file",
    "path",
    (fx) => ({ install: path.join(fx.bin, "bun") }),
  ],
  [
    "a symlinked install path",
    "path",
    (fx) => {
      symlinkSync(fx.install, path.join(fx.root, "link"));
      return { install: path.join(fx.root, "link") };
    },
  ],
  // 2. The top level of a work tree.
  [
    "a subdirectory of a work tree",
    "workTree",
    (fx) => ({ install: path.join(fx.install, "src") }),
  ],
  [
    "a bare repository",
    "workTree",
    (fx) => {
      git(fx.root, "clone", "-q", "--bare", fx.install, "bare.git");
      return { install: path.join(fx.root, "bare.git") };
    },
  ],
  [
    "a directory that is not a repository",
    "workTree",
    (fx) => ({ install: fx.bin }),
  ],
  [
    "a repository whose work tree is configured elsewhere",
    "workTree",
    (fx) => {
      git(fx.install, "config", "core.worktree", fx.bin);
      return {};
    },
  ],
  // 3. HEAD.
  ["a commit the install does not have", "head", () => ({ commit: pinned })],
  [
    "a HEAD one commit ahead of the pin",
    "head",
    () => ({ commit: template.parent }),
  ],
  // 4. The origin remote.
  [
    "an origin for another repository",
    "remote",
    (fx) => {
      git(fx.install, "remote", "set-url", "origin", other);
      return {};
    },
  ],
  [
    "an SSH origin",
    "remote",
    (fx) => {
      const url = `git@github.com:${repository}.git`;
      git(fx.install, "remote", "set-url", "origin", url);
      return {};
    },
  ],
  [
    "an origin with embedded credentials",
    "remote",
    (fx) => {
      const url = origin.replace("//", `//forge-bot:${secret}@`);
      git(fx.install, "remote", "set-url", "origin", url);
      return {};
    },
  ],
  [
    "a missing origin",
    "remote",
    (fx) => {
      git(fx.install, "remote", "remove", "origin");
      return {};
    },
  ],
  [
    "an origin with a second URL",
    "remote",
    (fx) => {
      git(fx.install, "remote", "set-url", "--add", "origin", `${origin}/`);
      return {};
    },
  ],
  [
    "an origin the install's configuration rewrites elsewhere",
    "remote",
    (fx) => {
      const key = "url.https://example.invalid/.insteadOf";
      git(fx.install, "config", key, "https://github.com/");
      return {};
    },
  ],
  [
    "an origin a job's GIT_CONFIG_COUNT would rewrite to the expected one",
    "remote",
    (fx) => {
      git(fx.install, "remote", "set-url", "origin", other);
      return {
        env: {
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: `url.${origin}.insteadOf`,
          GIT_CONFIG_VALUE_0: other,
        },
      };
    },
  ],
  // 5. Index flags and submodules.
  [
    "an assume-unchanged file",
    "flags",
    (fx) => {
      git(fx.install, "update-index", "--assume-unchanged", source);
      return {};
    },
  ],
  [
    "an assume-unchanged file whose bytes differ",
    "flags",
    (fx) => {
      git(fx.install, "update-index", "--assume-unchanged", source);
      write(fx, source, sameSize);
      expect(git(fx.install, "status", "--porcelain")).toBe("");
      return {};
    },
  ],
  [
    "an index Git cannot read",
    "flags",
    (fx) => {
      write(fx, ".git/index", "not an index\n");
      return {};
    },
  ],
  [
    "a skip-worktree file",
    "flags",
    (fx) => {
      git(fx.install, "update-index", "--skip-worktree", source);
      return {};
    },
  ],
  [
    "a submodule",
    "submodules",
    (fx) => {
      const entry = `160000,${template.parent},vendor/sub`;
      git(fx.install, "update-index", "--add", "--cacheinfo", entry);
      mkdirSync(path.join(fx.install, "vendor/sub"), { recursive: true });
      git(fx.install, "commit", "-q", "-m", "submodule");
      return { commit: git(fx.install, "rev-parse", "HEAD") };
    },
  ],
  // 6. The working tree.
  [
    "a modified tracked file",
    "tree",
    (fx) => {
      write(fx, source, "export const answer = 42;\n");
      return {};
    },
  ],
  [
    "a staged change whose file was put back",
    "tree",
    (fx) => {
      write(fx, source, sameSize);
      git(fx.install, "add", source);
      write(fx, source, original);
      return {};
    },
  ],
  [
    "a deleted tracked file",
    "tree",
    (fx) => {
      rmSync(path.join(fx.install, source));
      return {};
    },
  ],
  [
    "an untracked file",
    "tree",
    (fx) => {
      write(fx, "notes.txt", "left behind\n");
      return {};
    },
  ],
  [
    "an untracked file the install's configuration hides",
    "tree",
    (fx) => {
      write(fx, "notes.txt", "left behind\n");
      git(fx.install, "config", "status.showUntrackedFiles", "no");
      return {};
    },
  ],
  [
    "an untracked file the caller's global excludes ignore",
    "tree",
    (fx) => {
      write(fx, "notes.txt", "left behind\n");
      const ignore = path.join(fx.root, "caller home/ignore");
      const config = `[core]\n\texcludesFile = ${ignore}\n[status]\n\tshowUntrackedFiles = no\n`;
      return { env: callerHome(fx, config) };
    },
  ],
  [
    "an ignored file",
    "tree",
    (fx) => {
      mkdirSync(path.join(fx.install, "node_modules"));
      write(fx, "node_modules/left.js", "export {};\n");
      return {};
    },
  ],
  [
    "an executable bit the install's configuration ignores",
    "tree",
    (fx) => {
      chmodSync(path.join(fx.install, source), 0o755);
      git(fx.install, "config", "core.fileMode", "false");
      expect(git(fx.install, "status", "--porcelain")).toBe("");
      return {};
    },
  ],
  [
    "a same-size edit a configured clean filter hides from Git's status",
    "tree",
    (fx) => hideEdit(fx, source),
  ],
  [
    "the same hidden edit in an executable file",
    "tree",
    (fx) => hideEdit(fx, executable),
  ],
  [
    "a configuration that makes Git's status fail",
    "tree",
    (fx) => {
      git(fx.install, "config", "status.relativePaths", "maybe");
      return {};
    },
  ],
  [
    "a directory named .git below the top level",
    "tree",
    (fx) => {
      mkdirSync(path.join(fx.install, "src/.git"));
      write(fx, "src/.git/payload.ts", "export {};\n");
      expect(git(fx.install, "status", "--porcelain")).toBe("");
      return {};
    },
  ],
  [
    "an empty untracked directory",
    "tree",
    (fx) => {
      mkdirSync(path.join(fx.install, "src/deep/empty"));
      expect(git(fx.install, "status", "--porcelain")).toBe("");
      return {};
    },
  ],
  [
    "a directory named .git three levels down",
    "tree",
    (fx) => {
      mkdirSync(path.join(fx.install, "src/deep/.git"));
      write(fx, "src/deep/.git/payload.ts", "export {};\n");
      expect(git(fx.install, "status", "--porcelain")).toBe("");
      return {};
    },
  ],
  [
    "a file named .git below the top level",
    "tree",
    (fx) => {
      write(fx, "src/.git", "gitdir: /nowhere\n");
      expect(git(fx.install, "status", "--porcelain")).toBe("");
      return {};
    },
  ],
  [
    "a repository created inside a tracked directory",
    "tree",
    (fx) => {
      git(path.join(fx.install, "src"), "init", "-q");
      expect(git(fx.install, "status", "--porcelain")).toBe("");
      return {};
    },
  ],
  [
    "a directory named .GIT below the top level",
    "tree",
    (fx) => {
      mkdirSync(path.join(fx.install, "src/.GIT"));
      write(fx, "src/.GIT/payload.ts", "export {};\n");
      return {};
    },
  ],
  [
    "an untracked FIFO",
    "tree",
    (fx) => {
      mkfifo(path.join(fx.install, "src/pipe.ts"));
      expect(git(fx.install, "status", "--porcelain")).toBe("");
      return {};
    },
  ],
  [
    "a plain file holding a tracked symlink's text, with core.symlinks off",
    "tree",
    (fx) => {
      git(fx.install, "config", "core.symlinks", "false");
      rmSync(path.join(fx.install, "latest"));
      write(fx, "latest", source);
      expect(git(fx.install, "status", "--porcelain")).toBe("");
      return {};
    },
  ],
  [
    "a retargeted symlink that relaxed stat settings hide from Git's status",
    "tree",
    (fx) => {
      const link = path.join(fx.install, "latest");
      const past = new Date("2020-01-01T00:00:00Z");
      const later = new Date("2037-01-01T00:00:00Z");
      git(fx.install, "config", "core.checkStat", "minimal");
      git(fx.install, "config", "core.trustctime", "false");
      lutimesSync(link, past, past);
      git(fx.install, "update-index", "--refresh");
      // An index newer than its entries is not re-read as racily clean.
      utimesSync(path.join(fx.install, ".git/index"), later, later);
      rmSync(link);
      symlinkSync(source.replace(".ts", ".js"), link);
      lutimesSync(link, past, past);
      expect(git(fx.install, "status", "--porcelain")).toBe("");
      return {};
    },
  ],
  [
    "a replace ref that swaps the pinned commit for another",
    "tree",
    (fx) => {
      git(fx.install, "replace", template.commit, template.parent);
      git(fx.install, "reset", "-q", "--hard");
      expect(git(fx.install, "rev-parse", "HEAD")).toBe(template.commit);
      expect(git(fx.install, "status", "--porcelain")).toBe("");
      return {};
    },
  ],
  [
    "a modified install when GIT_DIR and GIT_WORK_TREE name a clean copy",
    "tree",
    (fx) => {
      const clean = path.join(fx.root, "clean");
      cpSync(fx.install, clean, { recursive: true, verbatimSymlinks: true });
      write(fx, source, sameSize);
      const env = { GIT_DIR: path.join(clean, ".git"), GIT_WORK_TREE: clean };
      return { env };
    },
  ],
];

test.each(failingInstalls)("%s fails its check", (_title, failure, arrange) =>
  withFixture(async (fx) => {
    const result = await verifyAsync(fx, arrange(fx));
    expect(result).toEqual(failed(failure));
    expect(result.stderr + result.stdout).not.toContain(secret);
  })
);

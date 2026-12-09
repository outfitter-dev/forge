import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  cpSync,
  existsSync,
  lutimesSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import {
  callerHome,
  caseSensitive,
  cleanupVerifyTrustedInstall,
  commitAll,
  deepChain,
  executable,
  failed,
  fixture,
  git,
  hideEdit,
  isRoot,
  linkPin,
  lock,
  mkfifo,
  origin,
  original,
  repository,
  sameSize,
  shortTemp,
  source,
  template,
  verified,
  verify,
  write,
} from "./verify-trusted-install-fixtures.ts";
import type {
  Failure,
  Fixture,
  Overrides,
} from "./verify-trusted-install-fixtures.ts";

const pinned = "a".repeat(40);

afterEach(cleanupVerifyTrustedInstall);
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
  // 7. The Bun pin.
  [
    "a missing .bun-version",
    "pin",
    (fx) => {
      rmSync(path.join(fx.install, ".bun-version"));
      return { commit: commitAll(fx) };
    },
  ],
  [
    "a .bun-version that is not a three-part version",
    "pin",
    (fx) => {
      write(fx, ".bun-version", "1.4\n");
      return { commit: commitAll(fx) };
    },
  ],
  [
    "a .bun-version linking to a directory",
    "pin",
    (fx) => ({ commit: linkPin(fx, fx.bin) }),
  ],
  [
    "a .bun-version linking to nothing",
    "pin",
    (fx) => ({ commit: linkPin(fx, path.join(fx.root, "absent")) }),
  ],
  [
    "a .bun-version with a leading v",
    "pin",
    (fx) => {
      write(fx, ".bun-version", "v1.4.4\n");
      return { commit: commitAll(fx) };
    },
  ],
  [
    "a .bun-version with a prerelease suffix",
    "pin",
    (fx) => {
      write(fx, ".bun-version", "1.4.4-canary\n");
      return { commit: commitAll(fx) };
    },
  ],
  [
    "a different Bun version",
    "bunVersion",
    () => ({ env: { TEST_BUN_VERSION: "1.4.5" } }),
  ],
  [
    "a Bun version the pin is only a prefix of",
    "bunVersion",
    () => ({ env: { TEST_BUN_VERSION: "1.4.40" } }),
  ],
  [
    "a Bun version with a prerelease suffix",
    "bunVersion",
    () => ({ env: { TEST_BUN_VERSION: "1.4.4-canary" } }),
  ],
  [
    "a Bun that prints a second line after the pin",
    "bunVersion",
    () => ({ env: { TEST_BUN_VERSION: "1.4.4\nextra" } }),
  ],
  [
    "a Bun that prints the pin and fails",
    "bunVersion",
    () => ({ env: { TEST_BUN_EXIT: "1" } }),
  ],
  ["no bun on PATH", "bunMissing", () => ({ env: { PATH: "/usr/bin:/bin" } })],
];

test.each(failingInstalls)("%s fails its check", (_title, failure, arrange) => {
  const fx = fixture();
  const result = verify(fx, arrange(fx));
  expect(result).toEqual(failed(failure));
  expect(result.stderr + result.stdout).not.toContain(secret);
});

test("a work tree configured as the install path plus a newline fails check 2", () => {
  const fx = fixture();
  const sibling = `${fx.install}\n`;
  cpSync(fx.install, sibling, {
    filter: (from) => path.basename(from) !== ".git",
    recursive: true,
    verbatimSymlinks: true,
  });
  git(fx.install, "config", "core.worktree", sibling);
  write(fx, "notes.txt", "left behind\n");
  expect(verify(fx)).toEqual(failed("workTree"));
});

test.skipIf(isRoot)(
  "an install directory the user cannot enter fails check 2 without naming it (not as root)",
  () => {
    const fx = fixture();
    lock(fx.install);
    expect(verify(fx)).toEqual(failed("workTree"));
  }
);

test.skipIf(isRoot)(
  "an untracked directory the user cannot read fails check 6 (not as root)",
  () => {
    const fx = fixture();
    mkdirSync(path.join(fx.install, "private"));
    write(fx, "private/left.ts", "export {};\n");
    lock(path.join(fx.install, "private"));
    expect(git(fx.install, "status", "--porcelain")).toBe("");
    expect(verify(fx)).toEqual(failed("tree"));
  }
);

test("an untracked file below a path too long for Git's status to open fails check 6", () => {
  const fx = fixture();
  deepChain("build", fx.install);
  try {
    const listed = git(fx.install, "status", "--porcelain", "-uall");
    expect(listed).toBe("");
    expect(verify(fx)).toEqual(failed("tree"));
  } finally {
    deepChain("remove", fx.install);
  }
});

test.skipIf(!shortTemp)(
  "an untracked unix socket fails check 6 (needs a writable /tmp)",
  () => {
    const fx = fixture("/tmp");
    const listener = Bun.listen({
      // Nothing connects; Bun requires a handler.
      socket: {
        data: (connection) => {
          connection.end();
        },
      },
      unix: path.join(fx.install, "src/s"),
    });
    try {
      expect(git(fx.install, "status", "--porcelain")).toBe("");
      expect(verify(fx)).toEqual(failed("tree"));
    } finally {
      listener.stop(true);
    }
  }
);

test.skipIf(isRoot)(
  "a .bun-version linking to a file the user cannot read fails check 7 without naming it (not as root)",
  () => {
    const fx = fixture();
    const pin = path.join(fx.root, "pin");
    writeFileSync(pin, "1.4.4\n");
    chmodSync(pin, 0);
    expect(verify(fx, { commit: linkPin(fx, pin) })).toEqual(failed("pin"));
  }
);

test("a .bun-version linking to a FIFO fails check 7 unread", () => {
  const fx = fixture();
  const fifo = path.join(fx.root, "pin");
  mkfifo(fifo);
  const commit = linkPin(fx, fifo);
  // If a broken script reads the FIFO, this writer hands it the pin, so it verifies instead of blocking.
  const writer = Bun.spawn(["/bin/sh", "-c", 'echo 1.4.4 > "$1"', "sh", fifo]);
  try {
    expect(verify(fx, { commit })).toEqual(failed("pin"));
  } finally {
    writer.kill();
  }
});

test("a tracked file replaced by a FIFO and flagged assume-unchanged fails check 5 unread", () => {
  const fx = fixture();
  const fifo = path.join(fx.install, source);
  git(fx.install, "update-index", "--assume-unchanged", source);
  rmSync(fifo);
  mkfifo(fifo);
  // If a broken script opens the FIFO, this writer lets its reader finish instead of blocking.
  const writer = Bun.spawn(["/bin/sh", "-c", ': > "$1"', "sh", fifo]);
  try {
    expect(verify(fx)).toEqual(failed("flags"));
  } finally {
    writer.kill();
  }
});

test.skipIf(!caseSensitive)(
  "a case-variant untracked file that core.ignoreCase hides fails check 6 (case-sensitive file systems only)",
  () => {
    const fx = fixture();
    git(fx.install, "config", "core.ignoreCase", "true");
    write(fx, source.replace("forge", "Forge"), sameSize);
    expect(git(fx.install, "status", "--porcelain")).toBe("");
    expect(verify(fx)).toEqual(failed("tree"));
  }
);

test.skipIf(caseSensitive)(
  "a case-only rename of a tracked file fails check 6 (case-insensitive file systems only)",
  () => {
    const fx = fixture();
    const renamed = path.join(fx.install, source.replace("forge", "Forge"));
    renameSync(path.join(fx.install, source), renamed);
    expect(git(fx.install, "status", "--porcelain")).toBe("");
    expect(verify(fx)).toEqual(failed("tree"));
  }
);

test("a configured fsmonitor program is not run", () => {
  const fx = fixture();
  const marker = path.join(fx.root, "fsmonitor ran");
  const hook = path.join(fx.bin, "fsmonitor");
  writeFileSync(hook, `#!/bin/bash\n: > "${marker}"\n`);
  chmodSync(hook, 0o755);
  // Git runs the value through a shell, and the path holds spaces.
  git(fx.install, "config", "core.fsmonitor", `'${hook}'`);
  expect(verify(fx)).toEqual(verified);
  expect(existsSync(marker)).toBe(false);
  git(fx.install, "status", "--porcelain");
  expect(existsSync(marker)).toBe(true);
});

test("verification leaves the install's index untouched", () => {
  const fx = fixture();
  const index = path.join(fx.install, ".git/index");
  const before = readFileSync(index);
  expect(verify(fx)).toEqual(verified);
  expect(readFileSync(index).equals(before)).toBe(true);
  // The copied files have new stat data, which Git's own status would record.
  git(fx.install, "status", "--porcelain");
  expect(readFileSync(index).equals(before)).toBe(false);
});

const hostile: [string, (fx: Fixture) => Record<string, string>][] = [
  ["GIT_DIR", (fx) => ({ GIT_DIR: path.join(fx.root, "absent/.git") })],
  ["GIT_WORK_TREE", (fx) => ({ GIT_WORK_TREE: fx.bin })],
  ["GIT_INDEX_FILE", (fx) => ({ GIT_INDEX_FILE: path.join(fx.bin, "bun") })],
  ["GIT_OBJECT_DIRECTORY", (fx) => ({ GIT_OBJECT_DIRECTORY: fx.bin })],
  [
    "GIT_ALTERNATE_OBJECT_DIRECTORIES, GIT_NAMESPACE and GIT_CEILING_DIRECTORIES",
    (fx) => ({
      GIT_ALTERNATE_OBJECT_DIRECTORIES: fx.bin,
      GIT_CEILING_DIRECTORIES: fx.install,
      GIT_NAMESPACE: "elsewhere",
    }),
  ],
  [
    "GIT_CONFIG_COUNT",
    () => ({
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "remote.origin.url",
      GIT_CONFIG_VALUE_0: "https://example.invalid/other.git",
    }),
  ],
  [
    "HOME, XDG_CONFIG_HOME and GIT_CONFIG_GLOBAL",
    (fx) =>
      callerHome(
        fx,
        `[core]\n\texcludesFile = ${path.join(fx.root, "caller home/ignore")}\n[url "https://example.invalid/"]\n\tinsteadOf = https://github.com/\n`
      ),
  ],
];

test.each(hostile)(
  "a clean install still verifies under a hostile %s",
  (_name, env) => {
    const fx = fixture();
    expect(verify(fx, { env: env(fx) })).toEqual(verified);
  }
);

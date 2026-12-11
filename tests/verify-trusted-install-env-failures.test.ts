import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import {
  callerHome,
  caseSensitive,
  cleanupVerifyTrustedInstall,
  commitAll,
  deepChain,
  failed,
  fixture,
  git,
  isRoot,
  linkPin,
  lock,
  mkfifo,
  sameSize,
  shortTemp,
  source,
  verified,
  verify,
  verifyAsync,
  withFixture,
  write,
} from "./verify-trusted-install-fixtures.ts";
import type {
  Failure,
  Fixture,
  Overrides,
} from "./verify-trusted-install-fixtures.ts";

afterEach(cleanupVerifyTrustedInstall);
const secret = "s3cr3t-t0ken";

const bunPinFailures: [string, Failure, (fx: Fixture) => Overrides][] = [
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

test.each(bunPinFailures)("%s fails its check", (_title, failure, arrange) =>
  withFixture(async (fx) => {
    const result = await verifyAsync(fx, arrange(fx));
    expect(result).toEqual(failed(failure));
    expect(result.stderr + result.stdout).not.toContain(secret);
  })
);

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
  (_name, env) =>
    withFixture(async (fx) => {
      expect(await verifyAsync(fx, { env: env(fx) })).toEqual(verified);
    })
);

import { expect } from "bun:test";
import {
  accessSync,
  chmodSync,
  constants,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

export const script = path.resolve(
  import.meta.dir,
  "../scripts/verify-trusted-install.sh"
);
export const repository = "acme/forge";
export const origin = `https://github.com/${repository}.git`;
export const source = "src/forge-cli.ts";
export const original = "export const answer = 1;\n";
export const sameSize = "export const answer = 2;\n";
export const executable = "run.sh";
export const usage =
  "Usage: scripts/verify-trusted-install.sh --install <absolute-dir> --repository <owner/name> --commit <40-hex>";

export const failures = {
  bunMissing: "bun is not on PATH.",
  bunVersion:
    "the Bun on PATH is not the version the install's .bun-version pins.",
  flags:
    "the install's index is unreadable or has entries flagged assume-unchanged or skip-worktree.",
  head: "the install's HEAD is not the expected commit.",
  path: "the install path is not an existing directory, or it is a symlink.",
  pin: "the install has no .bun-version holding a three-part version.",
  remote:
    "the install's origin remote is not the expected GitHub repository over HTTPS.",
  submodules: "the install has submodules.",
  tree: "the install's working tree is not exactly the expected commit.",
  workTree:
    "the install path is not the top level of a Git work tree owned by the user running this check.",
} as const;
export type Failure = keyof typeof failures;

// Fixture Git calls see no developer, system or XDG configuration.
export const home = mkdtempSync(
  path.join(tmpdir(), "forge trusted install home ")
);
export const git = (cwd: string, ...args: string[]) => {
  const child = Bun.spawnSync(["git", ...args], {
    cwd,
    env: {
      GIT_AUTHOR_EMAIL: "fixture@example.invalid",
      GIT_AUTHOR_NAME: "Fixture",
      GIT_COMMITTER_EMAIL: "fixture@example.invalid",
      GIT_COMMITTER_NAME: "Fixture",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      HOME: home,
      PATH: "/usr/bin:/bin",
    },
  });
  if (child.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")}: ${child.stderr.toString()}`);
  }
  return child.stdout.toString().trim();
};

/** One two-commit repository, built once and copied for each test. */
export const template = (() => {
  const install = path.join(home, "template");
  mkdirSync(path.join(install, "src/deep"), { recursive: true });
  git(install, "init", "-q", "-b", "main");
  writeFileSync(path.join(install, ".bun-version"), "1.4.4\n");
  writeFileSync(path.join(install, ".gitignore"), "node_modules/\n");
  // A file three levels down, and names that a line count or an option parser would misread.
  writeFileSync(path.join(install, "src/deep/notes.txt"), "notes\n");
  writeFileSync(path.join(install, "-dash"), "dash\n");
  writeFileSync(path.join(install, "new\nline"), "newline\n");
  writeFileSync(path.join(install, source), "export const answer = 0;\n");
  symlinkSync(source, path.join(install, "latest"));
  writeFileSync(path.join(install, executable), "#!/bin/sh\necho 1\n");
  chmodSync(path.join(install, executable), 0o755);
  git(install, "add", "-A");
  git(install, "commit", "-q", "-m", "one");
  const parent = git(install, "rev-parse", "HEAD");
  writeFileSync(path.join(install, source), original);
  git(install, "commit", "-q", "-a", "-m", "two");
  git(install, "remote", "add", "origin", origin);
  return { commit: git(install, "rev-parse", "HEAD"), install, parent };
})();

export interface Fixture {
  bin: string;
  install: string;
  root: string;
}
export interface Overrides {
  commit?: string;
  env?: Record<string, string>;
  install?: string;
}

export const roots: string[] = [];
/** Builds an isolated fixture without touching the shared cleanup array. */
export const createFixture = (parent = tmpdir()): Fixture => {
  const root = mkdtempSync(path.join(parent, "forge trusted install "));
  const install = path.join(root, "install");
  cpSync(template.install, install, {
    mode: constants.COPYFILE_FICLONE,
    recursive: true,
    verbatimSymlinks: true,
  });
  const bin = path.join(root, "bin");
  mkdirSync(bin);
  writeFileSync(
    path.join(bin, "bun"),
    `#!/bin/bash
[[ "$1" == --version ]] || exit 64
echo "\${TEST_BUN_VERSION:-1.4.4}"
[[ -z "\${TEST_BUN_STDERR:-}" ]] || echo "$TEST_BUN_STDERR" >&2
exit "\${TEST_BUN_EXIT:-0}"
`
  );
  chmodSync(path.join(bin, "bun"), 0o755);
  return { bin, install, root };
};

export const fixture = (parent = tmpdir()): Fixture => {
  const fx = createFixture(parent);
  roots.push(fx.root);
  return fx;
};

export const withFixture = async <T>(
  action: (fx: Fixture) => Promise<T>,
  parent = tmpdir()
): Promise<T> => {
  const fx = createFixture(parent);
  try {
    return await action(fx);
  } finally {
    rmSync(fx.root, { force: true, recursive: true });
  }
};

export const run = (args: string[], env: Record<string, string>) => {
  // The limit keeps a script that blocks, on a FIFO for instance, from hanging the suite.
  const child = Bun.spawnSync(["/bin/bash", script, ...args], {
    cwd: tmpdir(),
    env,
    timeout: 30_000,
  });
  return {
    exitCode: child.exitCode,
    stderr: child.stderr.toString(),
    stdout: child.stdout.toString(),
  };
};

export const runAsync = async (args: string[], env: Record<string, string>) => {
  const child = Bun.spawn(["/bin/bash", script, ...args], {
    cwd: tmpdir(),
    env,
    stderr: "pipe",
    stdout: "pipe",
  });
  const timer = setTimeout(() => {
    child.kill("SIGKILL");
  }, 30_000);
  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { exitCode, stderr, stdout };
  } finally {
    clearTimeout(timer);
  }
};

export const verify = (fx: Fixture, overrides: Overrides = {}) =>
  run(
    [
      "--install",
      overrides.install ?? fx.install,
      "--repository",
      repository,
      "--commit",
      overrides.commit ?? template.commit,
    ],
    { PATH: `${fx.bin}:/usr/bin:/bin`, ...overrides.env }
  );

export const verifyAsync = (fx: Fixture, overrides: Overrides = {}) =>
  runAsync(
    [
      "--install",
      overrides.install ?? fx.install,
      "--repository",
      repository,
      "--commit",
      overrides.commit ?? template.commit,
    ],
    { PATH: `${fx.bin}:/usr/bin:/bin`, ...overrides.env }
  );

export const verified = {
  exitCode: 0,
  stderr: "",
  stdout: `trusted install verified: ${repository} ${template.commit} bun 1.4.4\n`,
};
export const verifiedAt = (commit: string) => ({
  ...verified,
  stdout: verified.stdout.replace(template.commit, commit),
});
export const failed = (failure: Failure) => ({
  exitCode: 1,
  stderr: `Error: ${failures[failure]}\n`,
  stdout: "",
});

export const write = (fx: Fixture, file: string, contents: string) => {
  writeFileSync(path.join(fx.install, file), contents);
};
export const commitAll = (fx: Fixture) => {
  git(fx.install, "add", "-A");
  git(fx.install, "commit", "-q", "-m", "fixture");
  return git(fx.install, "rev-parse", "HEAD");
};
/** A caller's home whose Git configuration would change the answer if it were read. */
export const callerHome = (fx: Fixture, config: string) => {
  const directory = path.join(fx.root, "caller home");
  mkdirSync(path.join(directory, "xdg/git"), { recursive: true });
  writeFileSync(path.join(directory, "ignore"), "notes.txt\n");
  writeFileSync(path.join(directory, "xdg/git/ignore"), "notes.txt\n");
  writeFileSync(path.join(directory, ".gitconfig"), config);
  return {
    GIT_CONFIG_GLOBAL: path.join(directory, ".gitconfig"),
    HOME: directory,
    XDG_CONFIG_HOME: path.join(directory, "xdg"),
  };
};

export const mkfifo = (file: string) => {
  const child = Bun.spawnSync(["mkfifo", file], {
    env: { PATH: "/usr/bin:/bin" },
  });
  if (child.exitCode !== 0) {
    throw new Error(`mkfifo: ${child.stderr.toString()}`);
  }
};
/** Git's status reports nothing for a same-size edit when a clean filter prints the original. */
export const hideEdit = (fx: Fixture, file: string) => {
  const contents = readFileSync(path.join(fx.install, file), "utf-8");
  const attributes = path.join(fx.install, ".git/info/attributes");
  writeFileSync(attributes, `${file} filter=pinned\n`);
  const clean = `cat >/dev/null; printf '%s\\n' '${contents.trim()}'`;
  git(fx.install, "config", "filter.pinned.clean", clean);
  write(fx, file, contents.replace("1", "2"));
  expect(git(fx.install, "status", "--porcelain")).toBe("");
  return {};
};
/**
 * Builds or removes 240 nested directories with a file at the bottom: 5,040 bytes of path, past the
 * longest either macOS or Linux accepts in one call. Building goes by relative steps of 40 levels.
 * Removal falls back to single relative steps over whatever part of the chain exists, so that no
 * test leaves behind a tree the ordinary cleanup cannot delete.
 */
export const deepChain = (action: "build" | "remove", install: string) => {
  const name = "a".repeat(20);
  const chunk = Array.from({ length: 40 }, () => name).join("/");
  const steps = {
    build: `i=0; while [ "$i" -lt 6 ]; do mkdir -p ${chunk} && cd ${chunk} || exit 1; i=$((i + 1)); done; echo left > left.ts`,
    remove: `rm -rf ${name} 2>/dev/null; [ -e ${name} ] || exit 0; i=0; while [ -d ${name} ]; do cd ${name} || exit 1; i=$((i + 1)); done; rm -f left.ts; while [ "$i" -gt 0 ]; do cd .. && rmdir ${name} || exit 1; i=$((i - 1)); done`,
  };
  const child = Bun.spawnSync(["/bin/bash", "-c", steps[action]], {
    cwd: install,
    env: { PATH: "/usr/bin:/bin" },
  });
  if (child.exitCode !== 0) {
    throw new Error(`deep chain ${action}: ${child.stderr.toString()}`);
  }
};
/** Directories a test made unreadable, restored so that they can be removed. */
export const locked: string[] = [];
export const lock = (directory: string) => {
  chmodSync(directory, 0);
  locked.push(directory);
};
// Root reads and enters any directory, so those cases cannot be staged as root.
export const isRoot = process.getuid?.() === 0;
// A unix socket's path is limited to about a hundred bytes, which the default temporary directory
// can exceed, so the socket test builds its install under /tmp and needs to write there.
export const shortTemp = (() => {
  try {
    accessSync("/tmp", constants.W_OK);
    return true;
  } catch {
    return false;
  }
})();
/** Commits .bun-version as a symlink to the target and returns the commit. */
export const linkPin = (fx: Fixture, target: string) => {
  rmSync(path.join(fx.install, ".bun-version"));
  symlinkSync(target, path.join(fx.install, ".bun-version"));
  return commitAll(fx);
};
export const caseSensitive = (() => {
  writeFileSync(path.join(home, "case-probe"), "");
  return !existsSync(path.join(home, "CASE-PROBE"));
})();

export const cleanupVerifyTrustedInstall = (): void => {
  for (const directory of locked.splice(0)) {
    chmodSync(directory, 0o755);
  }
  for (const root of roots.splice(0)) {
    rmSync(root, { force: true, recursive: true });
  }
};
process.on("exit", () => {
  rmSync(home, { force: true, recursive: true });
});

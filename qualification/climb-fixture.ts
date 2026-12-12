import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

export const remote = "https://github.com/outfitter-dev/member.git";

const write = (cwd: string, file: string, text: string) => {
  writeFileSync(path.join(cwd, file), text);
};
const bytes = (cwd: string, file: string) => readFileSync(path.join(cwd, file));

/** Independent local repositories; no fixture operation uses a network remote. */
export const createFixture = () => {
  const root = realpathSync(
    mkdtempSync(path.join(tmpdir(), "forge-climb-proof-"))
  );
  const primary = path.join(root, "primary");
  const home = path.join(root, "home");
  const sibling = path.join(root, "sibling");
  const env = {
    GIT_CONFIG_GLOBAL: path.join(root, "gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TEMPLATE_DIR: path.join(root, "git-template"),
    HOME: path.join(root, "user"),
    JJ_CONFIG: path.join(root, "jj.toml"),
    NO_COLOR: "1",
    PATH: process.env.PATH ?? "",
  };
  mkdirSync(env.HOME);
  mkdirSync(env.GIT_TEMPLATE_DIR);
  writeFileSync(
    env.GIT_CONFIG_GLOBAL,
    "[user]\nname = Fixture\nemail = fixture@example.invalid\n[init]\ndefaultBranch = main\n"
  );
  writeFileSync(
    env.JJ_CONFIG,
    '[user]\nname = "Fixture"\nemail = "fixture@example.invalid"\n[ui]\ncolor = "never"\npaginate = "never"\n'
  );
  const run = (cwd: string, command: string, ...args: string[]): string => {
    const child = Bun.spawnSync([command, ...args], { cwd, env });
    if (child.exitCode !== 0) {
      throw new Error(child.stderr.toString());
    }
    return child.stdout.toString().trim();
  };
  const git = (cwd: string, ...args: string[]) => run(cwd, "git", ...args);
  const jj = (cwd: string, ...args: string[]) => run(cwd, "jj", ...args);
  try {
    git(root, "init", "--bare", "origin.git");
    jj(root, "git", "init", "--colocate", primary);
    jj(
      primary,
      "git",
      "remote",
      "add",
      "origin",
      path.join(root, "origin.git")
    );
    write(primary, "base.txt", "base\n");
    jj(primary, "commit", "-m", "base");
    jj(primary, "bookmark", "create", "main", "-r", "@-");
    jj(primary, "git", "push", "--bookmark", "main");
    git(root, "clone", path.join(root, "origin.git"), home);
    git(primary, "remote", "set-url", "origin", remote);
    jj(
      primary,
      "workspace",
      "add",
      "--colocate",
      "--name",
      "sibling",
      "-r",
      "main",
      sibling
    );
    write(
      home,
      "repos.json",
      JSON.stringify({ member: { purpose: "fixture", remote } })
    );
    mkdirSync(path.join(home, ".git/info"), { recursive: true });
    write(home, ".git/info/exclude", ".repos/\n");
    git(home, "config", "--local", "climb.member-member.primary", primary);
    write(home, "base.txt", "staged home edit\n");
    git(home, "add", "base.txt");
    write(primary, "unsaved.txt", "primary work\n");
    write(sibling, "unsaved.txt", "sibling work\n");
    return {
      bytes,
      env,
      git,
      home,
      jj,
      primary,
      root,
      sibling,
      write,
      [Symbol.dispose]: () => {
        rmSync(root, { force: true, recursive: true });
      },
    };
  } catch (error) {
    rmSync(root, { force: true, recursive: true });
    throw error;
  }
};

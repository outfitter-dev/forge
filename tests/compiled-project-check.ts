import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dir, "..");
const ENTRYPOINT = path.join(root, "src/buildkite-project-check.ts");
const transpiler = new Bun.Transpiler({ loader: "ts" });

/** Walks every relative local import reachable from `entry` in sorted order. */
const collectLocalDependencies = (entry: string): string[] => {
  const visited = new Set<string>();
  const queue = [entry];
  while (queue.length > 0) {
    const file = queue.pop();
    if (file === undefined || file === "" || visited.has(file)) {
      continue;
    }
    visited.add(file);
    const source = readFileSync(file, "utf-8");
    for (const entryImport of transpiler.scanImports(source)) {
      if (
        entryImport.path.startsWith("./") ||
        entryImport.path.startsWith("../")
      ) {
        const resolved = path.resolve(path.dirname(file), entryImport.path);
        if (!visited.has(resolved) && existsSync(resolved)) {
          queue.push(resolved);
        }
      }
    }
  }
  return [...visited].toSorted();
};

const isOwnedDirectory = (directory: string): boolean => {
  if (!existsSync(directory)) {
    return false;
  }
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    return false;
  }
  const uid = process.getuid?.();
  return uid === undefined || stat.uid === uid;
};

const resolveCacheDir = (): string => {
  const nodeModules = path.join(root, "node_modules");
  if (isOwnedDirectory(nodeModules)) {
    const cacheDir = path.join(nodeModules, ".cache", "forge-project-check");
    mkdirSync(cacheDir, { mode: 0o700, recursive: true });
    if (isOwnedDirectory(cacheDir)) {
      return cacheDir;
    }
  }
  const fallback = mkdtempSync(path.join(tmpdir(), "forge-project-check-"));
  process.on("exit", () => {
    rmSync(fallback, { force: true, recursive: true });
  });
  return fallback;
};

let cachedPath: string | null = null;

/**
 * Compiles `src/buildkite-project-check.ts` once per content hash of its full
 * local dependency graph into the checkout-owned cache directory.
 */
export const compiledProjectCheck = (): string => {
  if (cachedPath !== null && existsSync(cachedPath)) {
    return cachedPath;
  }
  const hash = createHash("sha256");
  hash.update(`${Bun.version}:${process.platform}:${process.arch}\0`);
  for (const file of collectLocalDependencies(ENTRYPOINT)) {
    hash.update(`${path.relative(root, file)}\0`);
    hash.update(readFileSync(file));
  }
  const cacheDir = resolveCacheDir();
  const target = path.join(cacheDir, `project-check-${hash.digest("hex")}`);
  if (!existsSync(target)) {
    const staging = `${target}.${process.pid}.${Date.now()}`;
    try {
      const build = Bun.spawnSync([
        process.execPath,
        "build",
        "--compile",
        "--no-compile-autoload-dotenv",
        "--no-compile-autoload-bunfig",
        ENTRYPOINT,
        "--outfile",
        staging,
      ]);
      if (build.exitCode !== 0) {
        throw new Error(build.stderr.toString());
      }
      renameSync(staging, target);
    } finally {
      if (existsSync(staging)) {
        rmSync(staging, { force: true });
      }
    }
  }
  cachedPath = target;
  return target;
};

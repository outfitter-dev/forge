import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dir, "..");
const ENTRYPOINT = path.join(root, "src/buildkite-project-check.ts");
const HASH_INPUTS = [
  "src/buildkite-project-check.ts",
  "src/run-check.ts",
  "src/check-source.ts",
  "src/check-config.ts",
  "src/check-project-admission.ts",
  "src/check-route.ts",
  "src/check-types.ts",
  "src/evidence-types.ts",
  "src/write-private-file.ts",
];

let cachedPath: string | null = null;

/**
 * Compiles `src/buildkite-project-check.ts` once per content hash so parallel
 * test workers share a single verified executable without redundant builds.
 */
export const compiledProjectCheck = (): string => {
  if (cachedPath !== null && existsSync(cachedPath)) {
    return cachedPath;
  }
  const hash = createHash("sha256");
  hash.update(`${Bun.version}:${process.platform}:${process.arch}\0`);
  for (const relative of HASH_INPUTS) {
    hash.update(`${relative}\0`);
    hash.update(readFileSync(path.join(root, relative)));
  }
  const cacheDir = path.join(tmpdir(), "forge-compiled-project-check-cache");
  mkdirSync(cacheDir, { mode: 0o700, recursive: true });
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

import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

export const DEFAULT_PACK_SUBPROCESS_TIMEOUT_MS = 60_000;
export const DEFAULT_PACK_SUBPROCESS_MAX_OUTPUT_BYTES = 1_048_576;

const MAX_TIMER_TIMEOUT_MS = 2_147_483_647;

export interface PackPackageOptions {
  maxOutputBytes?: number;
  timeoutMs?: number;
}

export interface PackedPackageManifest {
  name: string;
  version: string;
}

export interface PackedPackageArtifact {
  integrity: string;
  manifest: PackedPackageManifest;
}

export type PackPackageResult =
  | { artifact: PackedPackageArtifact; ok: true }
  | { ok: false; reason: string };

type SubprocessResult =
  | { exitCode: number; ok: true; stdout: string }
  | { ok: false; reason: "output-limit" | "timeout" };

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null &&
  typeof value === "object" &&
  !Array.isArray(value) &&
  (Object.getPrototypeOf(value) === Object.prototype ||
    Object.getPrototypeOf(value) === null);

const ownString = (
  value: Record<string, unknown>,
  key: string
): string | null => {
  if (!Object.hasOwn(value, key)) {
    return null;
  }
  const field = value[key];
  return typeof field === "string" && field.length > 0 ? field : null;
};

/** Canonical SHA-512 SRI over the exact packed tarball bytes. */
export const computeTarballIntegrity = (tarball: Uint8Array): string =>
  `sha512-${createHash("sha512").update(tarball).digest("base64")}`;

/**
 * Validates the manifest extracted from a packed tarball. Matches
 * `forge release publish-check`: string `name` and `version` are required, and
 * `publishConfig` may not set `tag`, `registry` or a scoped `@scope:registry`.
 */
export const inspectPackedManifest = (
  manifest: unknown
):
  | { manifest: PackedPackageManifest; ok: true }
  | { ok: false; reason: string } => {
  if (!isPlainObject(manifest)) {
    return { ok: false, reason: "Manifest must be a JSON object" };
  }
  const name = ownString(manifest, "name");
  const version = ownString(manifest, "version");
  if (name === null || version === null) {
    return { ok: false, reason: "Manifest has no string name and version" };
  }
  if (Object.hasOwn(manifest, "publishConfig")) {
    const config = manifest.publishConfig;
    if (config !== undefined && config !== null) {
      if (!isPlainObject(config)) {
        return {
          ok: false,
          reason: "Manifest publishConfig must be a JSON object",
        };
      }
      if (
        Object.keys(config).some(
          (key) => key === "tag" || key.endsWith("registry")
        )
      ) {
        return {
          ok: false,
          reason:
            "Manifest publishConfig may not set tag or registry; Forge's authorization chooses them",
        };
      }
    }
  }
  return { manifest: { name, version }, ok: true };
};

const isSafeTarballFilename = (filename: string): boolean =>
  filename.length > 0 &&
  filename !== "." &&
  filename !== ".." &&
  !filename.includes("/") &&
  !filename.includes("\\") &&
  filename.endsWith(".tgz") &&
  path.basename(filename) === filename;

/** Parses the single tarball filename reported by `npm pack --json`. */
export const parseNpmPackFilename = (stdout: string): string | null => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length !== 1) {
    return null;
  }
  const first: unknown = parsed[0];
  if (!isPlainObject(first)) {
    return null;
  }
  const filename = ownString(first, "filename");
  return filename !== null && isSafeTarballFilename(filename) ? filename : null;
};

const discoverPackedTarball = async (
  tempDir: string
): Promise<string | null> => {
  const entries = await readdir(tempDir, { withFileTypes: true });
  const visible = entries.filter((entry) => entry.name !== ".npm-cache");
  if (visible.length !== 1) {
    return null;
  }
  const [only] = visible;
  if (
    only === undefined ||
    only.isSymbolicLink() ||
    !only.isFile() ||
    !isSafeTarballFilename(only.name)
  ) {
    return null;
  }
  return only.name;
};

const readBoundedOutput = async (
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
  signal: AbortSignal,
  onExceed: () => void
): Promise<{ exceeded: false; bytes: Uint8Array } | { exceeded: true }> => {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  const onAbort = () => {
    void reader.cancel().catch(() => {
      // Ignore cancellation errors when enforcing subprocess limits.
    });
  };
  if (signal.aborted) {
    onAbort();
    return { bytes: new Uint8Array(0), exceeded: false };
  }
  signal.addEventListener("abort", onAbort, { once: true });
  const readAll = async (): Promise<boolean> => {
    if (signal.aborted) {
      return false;
    }
    const { done, value } = await reader.read();
    if (done) {
      return false;
    }
    total += value.byteLength;
    if (total > maxBytes) {
      onExceed();
      await reader.cancel().catch(() => {
        // Ignore cancellation errors when enforcing output bounds.
      });
      return true;
    }
    chunks.push(value);
    return await readAll();
  };
  try {
    if (await readAll()) {
      return { exceeded: true };
    }
  } catch {
    await reader.cancel().catch(() => {
      // Ignore stream errors after subprocess termination.
    });
    return { bytes: new Uint8Array(0), exceeded: false };
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes, exceeded: false };
};

const runSubprocess = async (
  command: string[],
  options: {
    cwd?: string;
    env: Record<string, string | undefined>;
    maxOutputBytes: number;
    timeoutMs: number;
  }
): Promise<SubprocessResult> => {
  const child = Bun.spawn(command, {
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    env: options.env,
    stderr: "pipe",
    stdin: "ignore",
    stdout: "pipe",
  });
  const controller = new AbortController();
  let timedOut = false;
  let exceeded = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const terminate = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    controller.abort();
    try {
      child.kill("SIGKILL");
    } catch {
      // Child may already have exited.
    }
  };
  timer = setTimeout(() => {
    if (exceeded) {
      return;
    }
    timedOut = true;
    terminate();
  }, options.timeoutMs);
  const handleExceed = () => {
    if (timedOut || exceeded) {
      return;
    }
    exceeded = true;
    terminate();
  };
  try {
    const [exitCode, stdoutRead, stderrRead] = await Promise.all([
      child.exited,
      readBoundedOutput(
        child.stdout,
        options.maxOutputBytes,
        controller.signal,
        handleExceed
      ),
      readBoundedOutput(
        child.stderr,
        options.maxOutputBytes,
        controller.signal,
        handleExceed
      ),
    ]);
    if (timedOut) {
      return { ok: false, reason: "timeout" };
    }
    if (exceeded || stdoutRead.exceeded || stderrRead.exceeded) {
      return { ok: false, reason: "output-limit" };
    }
    const stdout = new TextDecoder("utf-8", { fatal: false }).decode(
      stdoutRead.bytes
    );
    return { exitCode, ok: true, stdout };
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
    }
  }
};

const extractTarballManifest = async (
  tarballPath: string,
  env: Record<string, string | undefined>,
  limits: { maxOutputBytes: number; timeoutMs: number }
): Promise<
  { manifest: PackedPackageManifest; ok: true } | { ok: false; reason: string }
> => {
  let tarResult: SubprocessResult;
  try {
    tarResult = await runSubprocess(
      ["tar", "-xzOf", tarballPath, "package/package.json"],
      { env, ...limits }
    );
  } catch {
    return { ok: false, reason: "Unable to extract package/package.json" };
  }
  if (!tarResult.ok) {
    return {
      ok: false,
      reason:
        tarResult.reason === "timeout"
          ? "tar timed out extracting package/package.json"
          : "tar output exceeded limit",
    };
  }
  if (tarResult.exitCode !== 0) {
    return {
      ok: false,
      reason: "Failed to extract package/package.json from tarball",
    };
  }
  let manifestJson: unknown;
  try {
    manifestJson = JSON.parse(tarResult.stdout);
  } catch {
    return { ok: false, reason: "Packed package/package.json is not JSON" };
  }
  return inspectPackedManifest(manifestJson);
};

const validatePackOptions = (
  options: PackPackageOptions
):
  | { maxOutputBytes: number; ok: true; timeoutMs: number }
  | { ok: false; reason: string } => {
  const timeoutMs = options.timeoutMs ?? DEFAULT_PACK_SUBPROCESS_TIMEOUT_MS;
  if (
    !Number.isFinite(timeoutMs) ||
    timeoutMs <= 0 ||
    timeoutMs > MAX_TIMER_TIMEOUT_MS
  ) {
    return { ok: false, reason: "Invalid pack timeout" };
  }
  const maxOutputBytes =
    options.maxOutputBytes ?? DEFAULT_PACK_SUBPROCESS_MAX_OUTPUT_BYTES;
  if (!Number.isSafeInteger(maxOutputBytes) || maxOutputBytes <= 0) {
    return { ok: false, reason: "Invalid pack output limit" };
  }
  return { maxOutputBytes, ok: true, timeoutMs };
};

/**
 * Packs a package directory with `npm pack --ignore-scripts` into an isolated
 * temp directory, extracts `package/package.json` from the tarball via `tar`,
 * hashes the exact tarball bytes, and cleans up the temp directory.
 *
 * The packed tarball must be reproducible from a clean checkout at `sourceSha`
 * (no uncommitted or pre-built files) so `.github/workflows/npm-publish.yml`
 * computes the same canonical SHA-512 integrity.
 */
export const packPackageDirectory = async (
  packageDirectory: string,
  env: Record<string, string | undefined> = process.env,
  options: PackPackageOptions = {}
): Promise<PackPackageResult> => {
  const limits = validatePackOptions(options);
  if (!limits.ok) {
    return limits;
  }
  const resolvedDirectory = path.resolve(packageDirectory);
  try {
    const info = await stat(resolvedDirectory);
    if (!info.isDirectory()) {
      return { ok: false, reason: "Package directory does not exist" };
    }
  } catch {
    return { ok: false, reason: "Package directory does not exist" };
  }

  let tempDir: string | null = null;
  try {
    try {
      tempDir = await mkdtemp(path.join(tmpdir(), "forge-release-issue-"));
    } catch {
      return { ok: false, reason: "Unable to create temporary directory" };
    }
    const packEnv: Record<string, string | undefined> = {
      ...env,
      npm_config_cache: path.join(tempDir, ".npm-cache"),
    };
    let packResult: SubprocessResult;
    try {
      packResult = await runSubprocess(
        [
          "npm",
          "pack",
          "--ignore-scripts",
          "--pack-destination",
          tempDir,
          "--loglevel=error",
        ],
        { cwd: resolvedDirectory, env: packEnv, ...limits }
      );
    } catch {
      return { ok: false, reason: "Unable to run npm pack" };
    }
    if (!packResult.ok) {
      return {
        ok: false,
        reason:
          packResult.reason === "timeout"
            ? "npm pack timed out"
            : "npm pack output exceeded limit",
      };
    }
    if (packResult.exitCode !== 0) {
      return { ok: false, reason: "npm pack failed" };
    }
    const filename = await discoverPackedTarball(tempDir);
    if (filename === null) {
      return {
        ok: false,
        reason: "npm pack did not report a usable tarball filename",
      };
    }
    const tarballPath = path.join(tempDir, filename);
    if (path.dirname(tarballPath) !== tempDir) {
      return { ok: false, reason: "Packed tarball escaped temp directory" };
    }

    let tarballBytes: Buffer;
    try {
      tarballBytes = await readFile(tarballPath);
    } catch {
      return { ok: false, reason: "Unable to read packed tarball" };
    }
    const integrity = computeTarballIntegrity(tarballBytes);
    const inspected = await extractTarballManifest(tarballPath, env, limits);
    if (!inspected.ok) {
      return inspected;
    }
    return {
      artifact: { integrity, manifest: inspected.manifest },
      ok: true,
    };
  } finally {
    if (tempDir !== null) {
      await rm(tempDir, { force: true, recursive: true });
    }
  }
};

import { readFile } from "node:fs/promises";

import { abortableSleep, reconcileRelease } from "./release-reconcile.ts";
import type {
  ReleaseFetch,
  ReleaseReconcileDocument,
  ReleaseReconcileInputError,
} from "./release-reconcile.ts";

export const RELEASE_RECONCILE_SYNOPSIS =
  "forge release reconcile <authorization.json> [--run-id <number>] [--registry <url>] [--timeout-ms <n>] [--max-attempts <n>] [--no-wait]";

const VALUE_FLAGS = new Set<string>([
  "--run-id",
  "--registry",
  "--timeout-ms",
  "--max-attempts",
]);

const BOOLEAN_FLAGS = new Set<string>(["--no-wait"]);

export interface ReleaseReconcileRuntime {
  env: Record<string, string | undefined>;
  fetch: ReleaseFetch;
  initialDelayMs?: number;
  maxDelayMs?: number;
  now: () => number;
  sleep?: (milliseconds: number, signal: AbortSignal) => Promise<void>;
}

const inputError = (diagnostic: string): ReleaseReconcileInputError => ({
  diagnostic,
  kind: "forge-release-reconcile-input-error",
  schemaVersion: 1,
});

interface ParsedFlags {
  noWait: boolean;
  values: Map<string, string>;
}

const parseFlags = (rest: string[]): ParsedFlags | null => {
  const values = new Map<string, string>();
  const seen = new Set<string>();
  let noWait = false;
  let index = 0;
  while (index < rest.length) {
    const flag = rest[index];
    if (flag === undefined || flag.length === 0 || seen.has(flag)) {
      return null;
    }
    if (BOOLEAN_FLAGS.has(flag)) {
      seen.add(flag);
      noWait = true;
      index += 1;
      continue;
    }
    if (!VALUE_FLAGS.has(flag)) {
      return null;
    }
    const value = rest[index + 1];
    if (value === undefined || value.length === 0 || value.startsWith("--")) {
      return null;
    }
    seen.add(flag);
    values.set(flag, value);
    index += 2;
  }
  return { noWait, values };
};

const parseOptionalPositiveInteger = (
  raw: string | undefined,
  flag: string
):
  | { ok: true; value: number | undefined }
  | { error: ReleaseReconcileInputError; ok: false } => {
  if (raw === undefined) {
    return { ok: true, value: undefined };
  }
  if (!/^[1-9]\d*$/u.test(raw)) {
    return {
      error: inputError(`${flag} must be a positive integer`),
      ok: false,
    };
  }
  const value = Number(raw);
  return Number.isSafeInteger(value) && value > 0
    ? { ok: true, value }
    : { error: inputError(`${flag} must be a positive integer`), ok: false };
};

interface ParsedReconcileArgs {
  authorizationPath: string;
  maxAttempts: number | undefined;
  noWait: boolean;
  registry: string | undefined;
  runId: number | undefined;
  timeoutMs: number | undefined;
}

const parseReconcileArgs = (
  args: string[]
):
  | { ok: true; parsed: ParsedReconcileArgs }
  | { error: ReleaseReconcileInputError; ok: false } => {
  const [operation, authorizationPath, ...rest] = args;
  const parsed = parseFlags(rest);
  if (
    operation !== "reconcile" ||
    authorizationPath === undefined ||
    authorizationPath.length === 0 ||
    authorizationPath.startsWith("--") ||
    parsed === null
  ) {
    return {
      error: inputError(`Usage: ${RELEASE_RECONCILE_SYNOPSIS}`),
      ok: false,
    };
  }
  const runId = parseOptionalPositiveInteger(
    parsed.values.get("--run-id"),
    "--run-id"
  );
  if (!runId.ok) {
    return runId;
  }
  const timeoutMs = parseOptionalPositiveInteger(
    parsed.values.get("--timeout-ms"),
    "--timeout-ms"
  );
  if (!timeoutMs.ok) {
    return timeoutMs;
  }
  const maxAttempts = parseOptionalPositiveInteger(
    parsed.values.get("--max-attempts"),
    "--max-attempts"
  );
  if (!maxAttempts.ok) {
    return maxAttempts;
  }
  return {
    ok: true,
    parsed: {
      authorizationPath,
      maxAttempts: maxAttempts.value,
      noWait: parsed.noWait,
      registry: parsed.values.get("--registry"),
      runId: runId.value,
      timeoutMs: timeoutMs.value,
    },
  };
};

/**
 * Reads an authorization file, optionally polls the dispatched GitHub Actions
 * run, observes the npm registry with `observeNpmPublications`, and emits a
 * deterministic reconciliation document.
 */
export const runReleaseReconcile = async (
  args: string[],
  runtime: ReleaseReconcileRuntime
): Promise<ReleaseReconcileDocument | ReleaseReconcileInputError> => {
  const parsedArgs = parseReconcileArgs(args);
  if (!parsedArgs.ok) {
    return parsedArgs.error;
  }
  const { parsed } = parsedArgs;
  const token = runtime.env.FORGE_RELEASE_GITHUB_TOKEN;
  if (
    parsed.runId !== undefined &&
    (token === undefined || token.length === 0)
  ) {
    return inputError("Missing FORGE_RELEASE_GITHUB_TOKEN");
  }

  let authorization: unknown;
  try {
    authorization = JSON.parse(
      await readFile(parsed.authorizationPath, "utf-8")
    );
  } catch {
    return inputError("Unable to read the authorization");
  }

  return await reconcileRelease(
    {
      authorization,
      ...(runtime.initialDelayMs === undefined
        ? {}
        : { initialDelayMs: runtime.initialDelayMs }),
      ...(parsed.maxAttempts === undefined
        ? {}
        : { maxAttempts: parsed.maxAttempts }),
      ...(runtime.maxDelayMs === undefined
        ? {}
        : { maxDelayMs: runtime.maxDelayMs }),
      noWait: parsed.noWait,
      ...(parsed.registry === undefined ? {} : { registry: parsed.registry }),
      ...(parsed.runId === undefined ? {} : { runId: parsed.runId }),
      ...(parsed.timeoutMs === undefined
        ? {}
        : { timeoutMs: parsed.timeoutMs }),
      ...(token === undefined ? {} : { token }),
    },
    {
      fetch: runtime.fetch,
      now: runtime.now,
      sleep: runtime.sleep ?? abortableSleep,
    }
  );
};

import type { LockfileResult } from "./types.ts";

/**
 * Parks owns this comparison; Forge's generated-diff contract blocks lockfile
 * edits by design. It accepts exactly one change: the version of the named
 * workspace entry moving from the previous release to the new one. Every other
 * byte of meaning must match. A format it does not know becomes an evidence
 * repair, never a pass.
 */
const KNOWN_LOCKFILE_VERSIONS = new Set([2]);

/** bun.lock is JSON with trailing commas. Drop only commas that close a container. */
const stripTrailingCommas = (text: string): string => {
  let output = "";
  let inString = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text.charAt(index);
    if (inString) {
      output += char;
      if (char === "\\") {
        output += text.charAt(index + 1);
        index += 1;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }
    if (char === '"') {
      inString = true;
    } else if (char === ",") {
      const rest = text.slice(index + 1).trimStart();
      const before = output.trimEnd().at(-1);
      // Drop a trailing comma only after a real member or element, so `{,}` and
      // `[,]` stay invalid and fail to parse.
      const afterValue =
        before !== undefined &&
        before !== "{" &&
        before !== "[" &&
        before !== ",";
      if (afterValue && (rest.startsWith("}") || rest.startsWith("]"))) {
        continue;
      }
    }
    output += char;
  }
  return output;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const canonical = (value: unknown): unknown => {
  if (Array.isArray(value)) {
    return value.map(canonical);
  }
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.keys(value)
        .toSorted()
        .map((key) => [key, canonical(value[key])])
    );
  }
  return value;
};

const parse = (text: string): Record<string, unknown> | string => {
  try {
    const value: unknown = JSON.parse(stripTrailingCommas(text));
    return isRecord(value) ? value : "lockfile is not an object";
  } catch {
    return "lockfile does not parse as bun.lock text";
  }
};

const workspaceEntry = (
  lock: Record<string, unknown>,
  workspace: string
): Record<string, unknown> | null => {
  const { workspaces } = lock;
  if (!isRecord(workspaces)) {
    return null;
  }
  const entry = workspaces[workspace];
  return isRecord(entry) ? entry : null;
};

export interface LockfileComparison {
  base: string;
  head: string;
  workspace: string;
  fromVersion: string;
  toVersion: string;
}

export const compareLockfiles = (
  comparison: LockfileComparison
): LockfileResult => {
  const base = parse(comparison.base);
  const head = parse(comparison.head);
  if (typeof base === "string") {
    return { detail: base, result: "unknown-format" };
  }
  if (typeof head === "string") {
    return { detail: head, result: "unknown-format" };
  }
  for (const lock of [base, head]) {
    if (
      typeof lock.lockfileVersion !== "number" ||
      !KNOWN_LOCKFILE_VERSIONS.has(lock.lockfileVersion)
    ) {
      return {
        detail: `lockfileVersion ${String(lock.lockfileVersion)} is not one this comparison knows`,
        result: "unknown-format",
      };
    }
  }
  const baseEntry = workspaceEntry(base, comparison.workspace);
  const headEntry = workspaceEntry(head, comparison.workspace);
  if (baseEntry === null || headEntry === null) {
    return {
      detail: `workspace ${comparison.workspace} is missing`,
      result: "unknown-format",
    };
  }
  if (
    baseEntry.version !== comparison.fromVersion ||
    headEntry.version !== comparison.toVersion
  ) {
    return {
      detail: `workspace version is not ${comparison.fromVersion} → ${comparison.toVersion}`,
      result: "changed",
    };
  }
  const normalized = structuredClone(head);
  const normalizedEntry = workspaceEntry(normalized, comparison.workspace);
  if (normalizedEntry !== null) {
    normalizedEntry.version = comparison.fromVersion;
  }
  return JSON.stringify(canonical(normalized)) ===
    JSON.stringify(canonical(base))
    ? { result: "version-only" }
    : {
        detail: "the lockfile changes more than the workspace version",
        result: "changed",
      };
};

import { randomUUID } from "node:crypto";

import { MAX_AUTHORIZATION_LIFETIME_MS } from "./release-authorization.ts";
import {
  DEFAULT_RELEASE_TTL_SECONDS,
  issueReleaseAuthorization,
  packPackageDirectory,
} from "./release-issue.ts";
import type {
  PackPackageResult,
  ReleaseIssueDocument,
} from "./release-issue.ts";

export const RELEASE_ISSUE_SYNOPSIS =
  "forge release issue --package-dir <dir> --repository <owner/name> --source-sha <40-hex> --workflow-sha <40-hex> --dispatcher <login> --tag <dist-tag> [--environment <name>] [--workflow-path <path>] [--release-id <id>] [--ttl-seconds <n>]";

const REQUIRED_FLAGS = [
  "--package-dir",
  "--repository",
  "--source-sha",
  "--workflow-sha",
  "--dispatcher",
  "--tag",
] as const;

const ALL_FLAGS = new Set<string>([
  ...REQUIRED_FLAGS,
  "--environment",
  "--workflow-path",
  "--release-id",
  "--ttl-seconds",
]);

export interface ReleaseIssueInputError {
  diagnostic: string;
  kind: "forge-release-issue-input-error";
  schemaVersion: 1;
}

export interface ReleaseIssueRuntime {
  env?: Record<string, string | undefined>;
  now: () => Date;
  pack?: (packageDirectory: string) => Promise<PackPackageResult>;
  randomId?: () => string;
}

const inputError = (diagnostic: string): ReleaseIssueInputError => ({
  diagnostic,
  kind: "forge-release-issue-input-error",
  schemaVersion: 1,
});

const parseFlags = (rest: string[]): Map<string, string> | null => {
  const values = new Map<string, string>();
  for (let index = 0; index < rest.length; index += 2) {
    const flag = rest[index];
    const value = rest[index + 1];
    if (
      flag === undefined ||
      flag.length === 0 ||
      !ALL_FLAGS.has(flag) ||
      values.has(flag) ||
      value === undefined ||
      value.length === 0 ||
      value.startsWith("--")
    ) {
      return null;
    }
    values.set(flag, value);
  }
  return REQUIRED_FLAGS.every((flag) => values.has(flag)) ? values : null;
};

const parsePositiveInteger = (raw: string): number | null => {
  if (!/^[1-9]\d*$/u.test(raw)) {
    return null;
  }
  const value = Number(raw);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
};

interface ParsedIssueArgs {
  dispatcher: string;
  environment: string | undefined;
  packageDir: string;
  releaseId: string | undefined;
  repository: string;
  sourceSha: string;
  tag: string;
  ttlSeconds: number;
  workflowPath: string | undefined;
  workflowSha: string;
}

const parseIssueArgs = (
  args: string[]
):
  | { ok: true; parsed: ParsedIssueArgs }
  | { error: ReleaseIssueInputError; ok: false } => {
  const [operation, ...rest] = args;
  const flags = parseFlags(rest);
  if (operation !== "issue" || flags === null) {
    return { error: inputError(`Usage: ${RELEASE_ISSUE_SYNOPSIS}`), ok: false };
  }
  const rawTtl = flags.get("--ttl-seconds");
  const ttlSeconds =
    rawTtl === undefined
      ? DEFAULT_RELEASE_TTL_SECONDS
      : parsePositiveInteger(rawTtl);
  if (ttlSeconds === null) {
    return {
      error: inputError("--ttl-seconds must be a positive integer"),
      ok: false,
    };
  }
  if (ttlSeconds * 1000 > MAX_AUTHORIZATION_LIFETIME_MS) {
    return {
      error: inputError("Invalid release authorization: lifetime-too-long"),
      ok: false,
    };
  }
  return {
    ok: true,
    parsed: {
      dispatcher: flags.get("--dispatcher") ?? "",
      environment: flags.get("--environment"),
      packageDir: flags.get("--package-dir") ?? "",
      releaseId: flags.get("--release-id"),
      repository: flags.get("--repository") ?? "",
      sourceSha: flags.get("--source-sha") ?? "",
      tag: flags.get("--tag") ?? "",
      ttlSeconds,
      workflowPath: flags.get("--workflow-path"),
      workflowSha: flags.get("--workflow-sha") ?? "",
    },
  };
};

/**
 * Packs a package directory without running lifecycle scripts, computes its
 * canonical SHA-512 SRI, validates the packed manifest, and emits a validated
 * `ReleaseAuthorization` document ready for `forge release start`.
 */
export const runReleaseIssue = async (
  args: string[],
  runtime: ReleaseIssueRuntime
): Promise<ReleaseIssueDocument | ReleaseIssueInputError> => {
  const parsedArgs = parseIssueArgs(args);
  if (!parsedArgs.ok) {
    return parsedArgs.error;
  }
  const { parsed } = parsedArgs;
  const packed = runtime.pack
    ? await runtime.pack(parsed.packageDir)
    : await packPackageDirectory(parsed.packageDir, runtime.env);
  if (!packed.ok) {
    return inputError(packed.reason);
  }
  // Sample the clock after packing finishes so pack time does not eat into the TTL.
  const now = runtime.now();
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) {
    return inputError("Invalid release authorization: invalid-clock");
  }
  const releaseId =
    parsed.releaseId ?? (runtime.randomId ? runtime.randomId() : randomUUID());
  const issued = issueReleaseAuthorization({
    dispatcher: parsed.dispatcher,
    ...(parsed.environment === undefined
      ? {}
      : { environment: parsed.environment }),
    integrity: packed.artifact.integrity,
    now,
    packageName: packed.artifact.manifest.name,
    releaseId,
    repository: parsed.repository,
    sourceSha: parsed.sourceSha,
    tag: parsed.tag,
    ttlSeconds: parsed.ttlSeconds,
    version: packed.artifact.manifest.version,
    ...(parsed.workflowPath === undefined
      ? {}
      : { workflowPath: parsed.workflowPath }),
    workflowSha: parsed.workflowSha,
  });
  return issued.ok
    ? issued.document
    : inputError(`Invalid release authorization: ${issued.reason}`);
};

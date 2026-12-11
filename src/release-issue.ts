import { randomUUID } from "node:crypto";

import type { ReleaseAuthorization } from "./release-authorization-types.ts";
import { releaseAuthorizationDigest } from "./release-authorization-validation.ts";
import {
  claimReleaseAuthorization,
  MAX_AUTHORIZATION_LIFETIME_MS,
} from "./release-authorization.ts";

export {
  computeTarballIntegrity,
  DEFAULT_PACK_SUBPROCESS_MAX_OUTPUT_BYTES,
  DEFAULT_PACK_SUBPROCESS_TIMEOUT_MS,
  inspectPackedManifest,
  packPackageDirectory,
  parseNpmPackFilename,
} from "./release-issue-pack.ts";
export type {
  PackedPackageArtifact,
  PackedPackageManifest,
  PackPackageOptions,
  PackPackageResult,
} from "./release-issue-pack.ts";

export const DEFAULT_RELEASE_TTL_SECONDS = 1800;
export const DEFAULT_RELEASE_ENVIRONMENT = "npm-forge";
export const DEFAULT_RELEASE_WORKFLOW_PATH =
  ".github/workflows/npm-publish.yml";

export interface IssueReleaseAuthorizationInput {
  dispatcher: string;
  environment?: string;
  integrity: string;
  now: Date;
  packageName: string;
  releaseId?: string;
  repository: string;
  sourceSha: string;
  tag: string;
  ttlSeconds?: number;
  version: string;
  workflowPath?: string;
  workflowSha: string;
}

export interface ReleaseIssueDocument {
  authorization: ReleaseAuthorization;
  digest: string;
  integrity: string;
  kind: "forge-release-issue";
  packageName: string;
  schemaVersion: 1;
  version: string;
}

export type ReleaseIssueResult =
  | { document: ReleaseIssueDocument; ok: true }
  | { ok: false; reason: string };

const wholeSecondIso = (seconds: number): string | null => {
  const millis = seconds * 1000;
  if (!Number.isFinite(millis)) {
    return null;
  }
  const date = new Date(millis);
  if (!Number.isFinite(date.getTime())) {
    return null;
  }
  const year = date.getUTCFullYear();
  if (year < 0 || year > 9999) {
    return null;
  }
  return `${date.toISOString().slice(0, 19)}Z`;
};

/**
 * Pure authorization construction and validation. Checks digestability and
 * `claimReleaseAuthorization` lifetime bounds without touching any ledger.
 *
 * When paired with `.github/workflows/npm-publish.yml`, the package must pack
 * reproducibly from a clean checkout at `sourceSha` with `npm pack --ignore-scripts`
 * so the workflow's packed tarball SHA-512 matches this authorization's integrity.
 */
export const issueReleaseAuthorization = (
  input: IssueReleaseAuthorizationInput
): ReleaseIssueResult => {
  if (!(input.now instanceof Date) || !Number.isFinite(input.now.getTime())) {
    return { ok: false, reason: "invalid-clock" };
  }
  const ttlSeconds = input.ttlSeconds ?? DEFAULT_RELEASE_TTL_SECONDS;
  if (!Number.isSafeInteger(ttlSeconds) || ttlSeconds <= 0) {
    return { ok: false, reason: "invalid-ttl" };
  }
  if (ttlSeconds * 1000 > MAX_AUTHORIZATION_LIFETIME_MS) {
    return { ok: false, reason: "lifetime-too-long" };
  }
  const nowSeconds = Math.floor(input.now.getTime() / 1000);
  const nowIso = wholeSecondIso(nowSeconds);
  const expiresAt = wholeSecondIso(nowSeconds + ttlSeconds);
  if (nowIso === null || expiresAt === null) {
    return { ok: false, reason: "invalid-clock" };
  }
  const authorization: ReleaseAuthorization = {
    expiresAt,
    integrity: input.integrity,
    packageName: input.packageName,
    publisher: {
      dispatcher: input.dispatcher,
      environment: input.environment ?? DEFAULT_RELEASE_ENVIRONMENT,
      repository: input.repository,
      workflowPath: input.workflowPath ?? DEFAULT_RELEASE_WORKFLOW_PATH,
      workflowSha: input.workflowSha,
    },
    releaseId: input.releaseId ?? randomUUID(),
    sourceRepository: input.repository,
    sourceSha: input.sourceSha,
    tag: input.tag,
    version: input.version,
  };
  const digest = releaseAuthorizationDigest(authorization);
  if (digest === null) {
    return { ok: false, reason: "invalid-authorization" };
  }
  const claim = claimReleaseAuthorization(authorization, [], nowIso);
  if (claim.decision !== "claim") {
    return { ok: false, reason: claim.reason };
  }
  if (claim.digest !== digest) {
    return { ok: false, reason: "invalid-authorization" };
  }
  return {
    document: {
      authorization: claim.authorization,
      digest: claim.digest,
      integrity: claim.authorization.integrity,
      kind: "forge-release-issue",
      packageName: claim.authorization.packageName,
      schemaVersion: 1,
      version: claim.authorization.version,
    },
    ok: true,
  };
};

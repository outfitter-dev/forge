import { createHash } from "node:crypto";

import type {
  ConsumedReleaseAuthorization,
  PublishDispatchObservation,
  ReleaseAuthorization,
} from "./release-authorization-types.ts";
import { parseReleaseVersion } from "./release-version-validation.ts";
import { wholeSecondUtc } from "./utc-instant.ts";

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null &&
  typeof value === "object" &&
  !Array.isArray(value) &&
  (Object.getPrototypeOf(value) === Object.prototype ||
    Object.getPrototypeOf(value) === null);
const exactKeys = (value: Record<string, unknown>, keys: string[]): boolean =>
  Object.keys(value).length === keys.length &&
  keys.every((key) => Object.hasOwn(value, key));

const commit = (value: unknown): boolean =>
  typeof value === "string" && /^[0-9a-f]{40}$/u.test(value);
const repository = (value: unknown): boolean =>
  typeof value === "string" &&
  value.length <= 140 &&
  /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/u.test(value);
const selector = (value: unknown): boolean =>
  typeof value === "string" &&
  value.length > 0 &&
  value.length <= 128 &&
  /^[A-Za-z0-9._\-[\]]+$/u.test(value);
const workflowPath = (value: unknown): boolean =>
  typeof value === "string" &&
  /^\.github\/workflows\/[A-Za-z0-9._-]+\.ya?ml$/u.test(value);
// Same lowercase channel vocabulary as the release-version contract.
const tag = (value: unknown): boolean =>
  typeof value === "string" &&
  value.length <= 64 &&
  /^[a-z]+(?:-[a-z]+)*$/u.test(value);
const packageName = (value: unknown): boolean =>
  typeof value === "string" &&
  value.length <= 214 &&
  /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/u.test(value);
const version = (value: unknown): boolean =>
  typeof value === "string" &&
  value.length <= 256 &&
  parseReleaseVersion(value) !== null;
const integrity = (value: unknown): boolean =>
  typeof value === "string" && /^sha512-[A-Za-z0-9+/]{86}==$/u.test(value);
const instant = (value: unknown): boolean =>
  typeof value === "string" && wholeSecondUtc(value) !== null;
export const authorizationDigestPattern = /^sha256-[a-f0-9]{64}$/u;

const PUBLISHER_KEYS = [
  "repository",
  "workflowPath",
  "workflowSha",
  "environment",
  "dispatcher",
];
const AUTHORIZATION_KEYS = [
  "releaseId",
  "sourceRepository",
  "sourceSha",
  "publisher",
  "packageName",
  "version",
  "tag",
  "integrity",
  "expiresAt",
];

export const validAuthorization = (value: ReleaseAuthorization): boolean =>
  record(value) &&
  exactKeys(value, AUTHORIZATION_KEYS) &&
  selector(value.releaseId) &&
  repository(value.sourceRepository) &&
  commit(value.sourceSha) &&
  record(value.publisher) &&
  exactKeys(value.publisher, PUBLISHER_KEYS) &&
  repository(value.publisher.repository) &&
  workflowPath(value.publisher.workflowPath) &&
  commit(value.publisher.workflowSha) &&
  selector(value.publisher.environment) &&
  selector(value.publisher.dispatcher) &&
  packageName(value.packageName) &&
  version(value.version) &&
  tag(value.tag) &&
  integrity(value.integrity) &&
  instant(value.expiresAt);

export const validObservation = (value: PublishDispatchObservation): boolean =>
  record(value) &&
  exactKeys(value, [
    "digest",
    "publisherRepository",
    "workflowPath",
    "workflowSha",
    "environment",
    "triggeringActor",
    "sourceSha",
    "packageName",
    "version",
    "tag",
    "integrity",
    "observedAt",
  ]) &&
  typeof value.digest === "string" &&
  value.digest.length <= 80 &&
  repository(value.publisherRepository) &&
  workflowPath(value.workflowPath) &&
  commit(value.workflowSha) &&
  selector(value.environment) &&
  selector(value.triggeringActor) &&
  commit(value.sourceSha) &&
  packageName(value.packageName) &&
  version(value.version) &&
  tag(value.tag) &&
  integrity(value.integrity) &&
  instant(value.observedAt);

export const validLedgerEntry = (
  value: ConsumedReleaseAuthorization
): boolean =>
  record(value) &&
  exactKeys(value, ["releaseId", "digest"]) &&
  selector(value.releaseId) &&
  typeof value.digest === "string" &&
  authorizationDigestPattern.test(value.digest);

/** SHA-256 of the authorization with recursively sorted keys, or `null` when it is invalid. */
export const releaseAuthorizationDigest = (
  authorization: ReleaseAuthorization
): string | null => {
  if (!validAuthorization(authorization)) {
    return null;
  }
  const serialized = JSON.stringify(authorization, (_key, value: unknown) =>
    record(value)
      ? Object.fromEntries(
          Object.keys(value)
            .toSorted()
            .map((key) => [key, value[key]])
        )
      : value
  );
  return `sha256-${createHash("sha256").update(serialized).digest("hex")}`;
};

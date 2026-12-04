import type { NpmPublication } from "./npm-evidence-types.ts";
import type {
  AuthorizationClaimDecision,
  ConsumedReleaseAuthorization,
  PublishDispatchDecision,
  PublishDispatchObservation,
  PublishDispatchReason,
  ReleaseAuthorization,
} from "./release-authorization-types.ts";
import {
  digestOf,
  snapshot,
  validAuthorization,
  validLedgerEntry,
  validObservation,
} from "./release-authorization-validation.ts";
import { wholeSecondUtc } from "./utc-instant.ts";

/** A ledger past this size is refused. The ledger must be the complete history: dropping entries reopens release-id reuse. */
export const RELEASE_LEDGER_LIMIT = 10_000;
/** An authorization claimed now may not stay valid for more than a day. */
export const MAX_AUTHORIZATION_LIFETIME_MS = 24 * 60 * 60 * 1000;

const validLedger = (
  value: unknown
): value is ConsumedReleaseAuthorization[] => {
  if (!Array.isArray(value) || value.length > RELEASE_LEDGER_LIMIT) {
    return false;
  }
  const entries: unknown[] = value;
  if (!entries.every(validLedgerEntry)) {
    return false;
  }
  const digests = new Set(entries.map((entry) => entry.digest));
  const ids = new Set(entries.map((entry) => entry.releaseId));
  // Duplicates can only mean corruption or a lost compare-and-set race.
  return digests.size === entries.length && ids.size === entries.length;
};

/**
 * Decide whether Forge may spend an authorization, given every authorization it
 * has already spent. Pure: the caller must record `entry` with a
 * compare-and-set write before dispatching, so two racing claims cannot both win.
 */
export const claimReleaseAuthorization = (
  authorization: ReleaseAuthorization,
  consumed: readonly ConsumedReleaseAuthorization[],
  now: string
): AuthorizationClaimDecision => {
  const copy = snapshot(authorization);
  if (!validAuthorization(copy)) {
    return {
      decision: "refuse",
      digest: null,
      reason: "invalid-authorization",
    };
  }
  const digest = digestOf(copy);
  const nowMs = wholeSecondUtc(now);
  if (nowMs === null) {
    return { decision: "refuse", digest, reason: "invalid-clock" };
  }
  // A sparse array snapshots to explicit nulls, which fail entry validation.
  const ledger = snapshot(consumed);
  if (!validLedger(ledger)) {
    return { decision: "refuse", digest, reason: "invalid-ledger" };
  }
  if (ledger.some((entry) => entry.digest === digest)) {
    return { decision: "refuse", digest, reason: "replayed" };
  }
  if (ledger.some((entry) => entry.releaseId === copy.releaseId)) {
    return { decision: "refuse", digest, reason: "release-id-reused" };
  }
  const expiresMs = wholeSecondUtc(copy.expiresAt) ?? 0;
  if (nowMs >= expiresMs) {
    return { decision: "refuse", digest, reason: "expired" };
  }
  if (expiresMs - nowMs > MAX_AUTHORIZATION_LIFETIME_MS) {
    return { decision: "refuse", digest, reason: "lifetime-too-long" };
  }
  return {
    authorization: copy,
    decision: "claim",
    digest,
    entry: { digest, releaseId: copy.releaseId },
  };
};

/**
 * The publisher run's own check, made immediately before `npm publish`. Every
 * bound field must match what the run observed about itself and its tarball.
 */
export const evaluatePublishDispatch = (
  authorization: ReleaseAuthorization,
  observation: PublishDispatchObservation
): PublishDispatchDecision => {
  const expected = snapshot(authorization);
  if (!validAuthorization(expected)) {
    return {
      decision: "refuse",
      digest: null,
      reasons: ["invalid-authorization"],
    };
  }
  const digest = digestOf(expected);
  const seen = snapshot(observation);
  if (!validObservation(seen)) {
    return { decision: "refuse", digest, reasons: ["invalid-observation"] };
  }
  const { publisher } = expected;
  const reasons: PublishDispatchReason[] = [];
  const require = (ok: boolean, reason: PublishDispatchReason) => {
    if (!ok) {
      reasons.push(reason);
    }
  };
  require(seen.digest === digest, "digest-mismatch");
  require((wholeSecondUtc(seen.observedAt) ?? Infinity) <
    (wholeSecondUtc(expected.expiresAt) ?? 0), "expired");
  require(seen.publisherRepository === publisher.repository &&
    seen.workflowPath === publisher.workflowPath &&
    seen.workflowSha === publisher.workflowSha &&
    seen.environment === publisher.environment, "publisher-mismatch");
  require(seen.triggeringActor === publisher.dispatcher, "dispatcher-mismatch");
  require(seen.sourceRepository === expected.sourceRepository &&
    seen.sourceSha === expected.sourceSha, "source-mismatch");
  require(seen.packageName === expected.packageName &&
    seen.version === expected.version &&
    seen.tag === expected.tag, "package-mismatch");
  require(seen.integrity === expected.integrity, "integrity-mismatch");
  return {
    decision: reasons.length === 0 ? "publish" : "refuse",
    digest,
    reasons,
  };
};

/**
 * The registry readback Forge expects once an authorized publish has run. Feed
 * it to `observeNpmPublications`: a lost publish response or a duplicate
 * callback reconciles by readback, never by publishing again.
 */
export const authorizedPublication = (
  authorization: ReleaseAuthorization
): NpmPublication | null => {
  const copy = snapshot(authorization);
  return validAuthorization(copy)
    ? {
        integrity: copy.integrity,
        name: copy.packageName,
        tag: copy.tag,
        version: copy.version,
      }
    : null;
};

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
  releaseAuthorizationDigest,
  validLedgerEntry,
  validObservation,
} from "./release-authorization-validation.ts";
import { wholeSecondUtc } from "./utc-instant.ts";

const LEDGER_LIMIT = 10_000;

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
  const digest = releaseAuthorizationDigest(authorization);
  const nowMs = wholeSecondUtc(now);
  if (digest === null || nowMs === null) {
    return { decision: "refuse", digest, reason: "invalid-authorization" };
  }
  if (
    !Array.isArray(consumed) ||
    consumed.length > LEDGER_LIMIT ||
    ![...consumed].every(validLedgerEntry)
  ) {
    return { decision: "refuse", digest, reason: "invalid-ledger" };
  }
  if (consumed.some((entry) => entry.digest === digest)) {
    return { decision: "refuse", digest, reason: "replayed" };
  }
  if (consumed.some((entry) => entry.releaseId === authorization.releaseId)) {
    return { decision: "refuse", digest, reason: "release-id-reused" };
  }
  if (nowMs >= (wholeSecondUtc(authorization.expiresAt) ?? 0)) {
    return { decision: "refuse", digest, reason: "expired" };
  }
  return {
    decision: "claim",
    digest,
    entry: { digest, releaseId: authorization.releaseId },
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
  const digest = releaseAuthorizationDigest(authorization);
  if (digest === null) {
    return { decision: "refuse", digest, reasons: ["invalid-authorization"] };
  }
  if (!validObservation(observation)) {
    return { decision: "refuse", digest, reasons: ["invalid-observation"] };
  }
  const { publisher } = authorization;
  const reasons: PublishDispatchReason[] = [];
  const require = (ok: boolean, reason: PublishDispatchReason) => {
    if (!ok) {
      reasons.push(reason);
    }
  };
  require(observation.digest === digest, "digest-mismatch");
  require((wholeSecondUtc(observation.observedAt) ?? Infinity) <
    (wholeSecondUtc(authorization.expiresAt) ?? 0), "expired");
  require(observation.publisherRepository === publisher.repository &&
    observation.workflowPath === publisher.workflowPath &&
    observation.workflowSha === publisher.workflowSha &&
    observation.environment === publisher.environment, "publisher-mismatch");
  require(observation.triggeringActor ===
    publisher.dispatcher, "dispatcher-mismatch");
  require(observation.sourceSha === authorization.sourceSha, "source-mismatch");
  require(observation.packageName === authorization.packageName &&
    observation.version === authorization.version &&
    observation.tag === authorization.tag, "package-mismatch");
  require(observation.integrity ===
    authorization.integrity, "integrity-mismatch");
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
): NpmPublication | null =>
  releaseAuthorizationDigest(authorization) === null
    ? null
    : {
        integrity: authorization.integrity,
        name: authorization.packageName,
        tag: authorization.tag,
        version: authorization.version,
      };

import { buildkiteUuid, fullCommit } from "./buildkite-job.ts";
import { digest } from "./check-config.ts";
import { planDigest } from "./check-plan-profile.ts";
import type { AdmittedCheckPlan, PlannedCheck } from "./check-plan-types.ts";
import { captureReason } from "./check-result-capture.ts";
import { parseReceipt, receiptReason } from "./check-result-receipt.ts";
import type {
  CheckAttempt,
  CheckResultObservation,
  VerifiedCheckResult,
} from "./check-result-types.ts";
import {
  isLiteralFalse,
  isLowerHexDigest,
} from "./evidence-validation-primitives.ts";
import { isRecord } from "./github-response.ts";

const IDENTITY_FIELDS = [
  "organizationId",
  "pipelineId",
  "buildId",
  "jobId",
  "queueId",
  "stepKey",
  "buildSource",
  "launcherDigest",
] as const;
const UUID_FIELDS = [
  "organizationId",
  "pipelineId",
  "buildId",
  "jobId",
  "queueId",
] as const;
const PENDING = new Set([
  "scheduled",
  "assigned",
  "accepted",
  "running",
  "waiting",
  "blocked",
  "canceling",
]);
const text = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length > 0 &&
  value.length <= 200 &&
  value.trim() === value;

const validAttempt = (
  plan: AdmittedCheckPlan,
  check: PlannedCheck,
  attempt: CheckAttempt
): boolean =>
  attempt.planIdentity === plan.identity &&
  attempt.checkId === check.id &&
  attempt.state === "current" &&
  text(attempt.attemptId) &&
  fullCommit(attempt.runnerRevision) &&
  check.routes.some((entry) => entry.id === attempt.routeId) &&
  isRecord(attempt.provider) &&
  UUID_FIELDS.every((field) => buildkiteUuid(attempt.provider[field])) &&
  text(attempt.provider.stepKey) &&
  isLowerHexDigest(attempt.provider.launcherDigest, 64) &&
  ["api", "ui", "webhook"].includes(attempt.provider.buildSource);

interface StateReason {
  state: VerifiedCheckResult["state"];
  reason: string;
}
const providerState = (
  plan: AdmittedCheckPlan,
  check: PlannedCheck,
  attempt: CheckAttempt,
  observation: CheckResultObservation
): StateReason | null => {
  const { job } = observation;
  if (
    !isRecord(job) ||
    job.type !== "script" ||
    IDENTITY_FIELDS.some((field) => job[field] !== attempt.provider[field]) ||
    job.repository !== plan.repository ||
    job.commit !== plan.head
  ) {
    return { reason: "job-identity-mismatch", state: "blocked" };
  }
  if (
    job.producerIdentity !==
    check.routes.find((entry) => entry.id === attempt.routeId)
      ?.provenanceIdentity
  ) {
    return { reason: "producer-mismatch", state: "blocked" };
  }
  if (
    !isRecord(job.native) ||
    job.native.os !== check.requirements.os ||
    job.native.arch !== check.requirements.arch
  ) {
    return { reason: "provider-capability-mismatch", state: "blocked" };
  }
  if (
    !isLiteralFalse(job.retried) ||
    job.retriedInJobId !== null ||
    !isLiteralFalse(job.softFailed)
  ) {
    return { reason: "job-ineligible", state: "blocked" };
  }
  if (PENDING.has(job.state)) {
    return { reason: "job-pending", state: "pending" };
  }
  if (job.state === "canceled") {
    return { reason: "job-canceled", state: "canceled" };
  }
  if (job.state === "failed" || job.state === "timed_out") {
    return { reason: "job-failed", state: "failed" };
  }
  if (job.state !== "passed" || job.exitStatus !== 0) {
    return { reason: "job-incomplete", state: "blocked" };
  }
  return null;
};

/** Verifies correlated trusted observations; it does not authenticate a transport. */
export const verifyCheckResult = (
  plan: AdmittedCheckPlan,
  check: PlannedCheck,
  attempt: CheckAttempt,
  observation: CheckResultObservation
): VerifiedCheckResult => {
  const result = (
    state: VerifiedCheckResult["state"],
    reason: string
  ): VerifiedCheckResult => ({
    attemptId: attempt.attemptId,
    checkId: check.id,
    evidenceIdentity: null,
    reasons: [reason],
    routeId: attempt.routeId,
    state,
  });
  if (!validAttempt(plan, check, attempt)) {
    return result("blocked", "attempt-invalid");
  }
  if (
    observation.checkId !== check.id ||
    observation.attemptId !== attempt.attemptId
  ) {
    return result("blocked", "observation-mismatch");
  }
  const provider = providerState(plan, check, attempt, observation);
  if (provider !== null) {
    return result(provider.state, provider.reason);
  }
  const reason = captureReason(observation.capture, plan, check, attempt);
  if (reason !== null || observation.capture === null) {
    return result("blocked", reason ?? "capture-invalid");
  }
  const bytes = observation.receiptBytes;
  if (
    !(bytes instanceof Uint8Array) ||
    bytes.byteLength === 0 ||
    bytes.byteLength > 64 * 1024
  ) {
    return result("blocked", "receipt-unavailable");
  }
  if (digest(bytes) !== observation.capture.receiptSha256) {
    return result("blocked", "receipt-digest-mismatch");
  }
  const receipt = parseReceipt(bytes);
  if (receipt === null) {
    return result("blocked", "receipt-invalid");
  }
  const receiptFailure = receiptReason(
    receipt,
    plan,
    check,
    observation.capture
  );
  return receiptFailure === null
    ? {
        ...result("passed", "passed"),
        evidenceIdentity: planDigest(observation.capture),
        reasons: [],
      }
    : result("blocked", receiptFailure);
};

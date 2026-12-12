import { buildkiteUuid, fullCommit } from "./buildkite-job.ts";
import type { AdmittedCheckPlan, PlannedCheck } from "./check-plan-types.ts";
import type { CheckAttempt, CheckCapture } from "./check-result-types.ts";
import { isRecord } from "./github-response.ts";

const hash = (value: unknown): value is string =>
  typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
const text = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length > 0 &&
  value.length <= 200 &&
  value.trim() === value;
const timestamp = (value: unknown): value is string =>
  typeof value === "string" && Number.isFinite(Date.parse(value));
const exact = (value: Record<string, unknown>, keys: string[]) =>
  Object.keys(value).length === keys.length &&
  keys.every((key) => Object.hasOwn(value, key));

const validRuntime = (value: Record<string, unknown>): boolean =>
  isRecord(value.native) &&
  exact(value.native, ["os", "arch"]) &&
  text(value.native.os) &&
  text(value.native.arch) &&
  isRecord(value.runtime) &&
  exact(value.runtime, ["bun", "platform", "arch"]) &&
  [value.runtime.bun, value.runtime.platform, value.runtime.arch].every(text);

const validExecution = (value: unknown): boolean =>
  isRecord(value) &&
  exact(value, ["id", "mode", "startedAt", "finishedAt"]) &&
  text(value.id) &&
  value.mode === "fresh" &&
  timestamp(value.startedAt) &&
  timestamp(value.finishedAt) &&
  Date.parse(value.finishedAt) >= Date.parse(value.startedAt);

export const validCheckCapture = (value: unknown): value is CheckCapture =>
  isRecord(value) &&
  exact(value, [
    "schemaVersion",
    "kind",
    "planIdentity",
    "checkId",
    "attemptId",
    "routeId",
    "jobId",
    "receiptSha256",
    "requirementsDigest",
    "runnerExitCode",
    "provenanceIdentity",
    "provenanceDigest",
    "isolationDigest",
    "toolchainProfileDigest",
    "runnerRevision",
    "native",
    "runtime",
    "execution",
  ]) &&
  value.schemaVersion === 1 &&
  value.kind === "forge-check-capture" &&
  [
    value.planIdentity,
    value.receiptSha256,
    value.requirementsDigest,
    value.provenanceDigest,
    value.isolationDigest,
    value.toolchainProfileDigest,
  ].every(hash) &&
  [
    value.checkId,
    value.attemptId,
    value.routeId,
    value.provenanceIdentity,
  ].every(text) &&
  buildkiteUuid(value.jobId) &&
  fullCommit(value.runnerRevision) &&
  Number.isInteger(value.runnerExitCode) &&
  validRuntime(value) &&
  validExecution(value.execution);

export const captureReason = (
  value: unknown,
  plan: AdmittedCheckPlan,
  check: PlannedCheck,
  attempt: CheckAttempt
): string | null => {
  if (!validCheckCapture(value)) {
    return "capture-invalid";
  }
  const route = check.routes.find((entry) => entry.id === attempt.routeId);
  if (
    !route ||
    ![
      [value.planIdentity, plan.identity],
      [value.checkId, check.id],
      [value.requirementsDigest, check.requirementsDigest],
      [value.attemptId, attempt.attemptId],
      [value.routeId, route.id],
      [value.jobId, attempt.provider.jobId],
      [value.runnerRevision, attempt.runnerRevision],
      [value.execution.id, attempt.attemptId],
      [value.provenanceIdentity, route.provenanceIdentity],
      [value.provenanceDigest, route.provenanceDigest],
      [value.isolationDigest, route.isolationDigest],
      [value.toolchainProfileDigest, route.toolchainProfileDigest],
    ].every(([actual, expected]) => actual === expected)
  ) {
    return "capture-mismatch";
  }
  if (
    ![
      [value.native.os, check.requirements.os],
      [value.native.arch, check.requirements.arch],
      [value.runtime.platform, check.requirements.os],
      [value.runtime.arch, check.requirements.arch],
      [value.runtime.bun, route.toolchainPins.bun],
    ].every(([actual, expected]) => actual === expected)
  ) {
    return "runtime-mismatch";
  }
  return null;
};

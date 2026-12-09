import { fullCommit } from "./buildkite-job.ts";
import type { AdmittedCheckPlan, PlannedCheck } from "./check-plan-types.ts";
import type { CheckCapture } from "./check-result-types.ts";
import { checkRouteReason } from "./check-route.ts";
import type { CheckReceipt, CheckSource } from "./check-types.ts";
import { isRecord } from "./github-response.ts";
import { isCheckReceiptObservation } from "./normalize-check-receipts.ts";

const SOURCE_FIELDS = [
  "head",
  "tree",
  "base",
  "mergeBase",
  "worktreeDigest",
  "indexDigest",
  "dirty",
  "untracked",
  "coverage",
] as const;
const hash = (value: unknown): value is string =>
  typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
const timestamp = (value: unknown): value is string =>
  typeof value === "string" && Number.isFinite(Date.parse(value));
const stableSource = (
  source: unknown,
  plan: AdmittedCheckPlan
): source is CheckSource =>
  isRecord(source) &&
  source.head === plan.head &&
  source.base === plan.base &&
  fullCommit(source.tree) &&
  (source.mergeBase === null || fullCommit(source.mergeBase)) &&
  hash(source.worktreeDigest) &&
  hash(source.indexDigest) &&
  source.dirty === false &&
  source.untracked === 0 &&
  source.coverage === "tracked-and-nonignored-untracked";

export const parseReceipt = (bytes: Uint8Array): CheckReceipt | null => {
  try {
    const value: unknown = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes)
    );
    return isCheckReceiptObservation(value) ? (value as CheckReceipt) : null;
  } catch {
    return null;
  }
};

export const receiptReason = (
  receipt: CheckReceipt,
  plan: AdmittedCheckPlan,
  check: PlannedCheck,
  capture: CheckCapture
): string | null => {
  const routeFailure = checkRouteReason(receipt.route, {
    attemptId: capture.attemptId,
    id: capture.routeId,
    jobId: capture.jobId,
  });
  if (routeFailure !== null) {
    return routeFailure;
  }
  if (
    receipt.repository !== plan.repository ||
    !stableSource(receipt.sourceBefore, plan) ||
    !stableSource(receipt.sourceAfter, plan)
  ) {
    return "receipt-subject-mismatch";
  }
  if (
    !SOURCE_FIELDS.every(
      (field) => receipt.sourceBefore?.[field] === receipt.sourceAfter?.[field]
    )
  ) {
    return "receipt-source-changed";
  }
  if (
    receipt.configBefore !== plan.configDigest ||
    receipt.configAfter !== plan.configDigest ||
    receipt.check?.id !== check.id ||
    receipt.check.commandDigest !== check.commandDigest
  ) {
    return "receipt-config-mismatch";
  }
  if (
    !isRecord(receipt.runtime) ||
    ["bun", "platform", "arch"].some(
      (field) =>
        receipt.runtime[field as keyof CheckReceipt["runtime"]] !==
        capture.runtime[field as keyof CheckReceipt["runtime"]]
    )
  ) {
    return "receipt-runtime-mismatch";
  }
  if (
    !timestamp(receipt.startedAt) ||
    !timestamp(receipt.finishedAt) ||
    Date.parse(receipt.startedAt) < Date.parse(capture.execution.startedAt) ||
    Date.parse(receipt.finishedAt) > Date.parse(capture.execution.finishedAt) ||
    Date.parse(receipt.finishedAt) < Date.parse(receipt.startedAt)
  ) {
    return "receipt-execution-stale";
  }
  if (
    ![
      [receipt.recording.state, "persisted"],
      [receipt.admission, "started"],
      [receipt.completion, "observed"],
      [receipt.evidence, "stable"],
      [receipt.cancellation, null],
      [receipt.signal, null],
      [receipt.outcome, "passed"],
      [receipt.exitCode, 0],
      [capture.runnerExitCode, 0],
    ].every(([actual, expected]) => actual === expected)
  ) {
    return "receipt-nonpassing";
  }
  return null;
};

import { fullCommit } from "./buildkite-job.ts";
import type { AdmittedCheckPlan, PlannedCheck } from "./check-plan-types.ts";
import type { CheckCapture } from "./check-result-types.ts";
import { checkRouteReason } from "./check-route.ts";
import type { CheckReceipt, CheckSource } from "./check-types.ts";
import type { CheckSandboxContext } from "./evidence-types.ts";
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
const RUNTIME_FIELDS = ["bun", "platform", "arch"] as const;
const hash = (value: unknown): value is string =>
  typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
const timestamp = (value: unknown): value is string =>
  typeof value === "string" && Number.isFinite(Date.parse(value));
const optionalText = (value: unknown): value is string | null =>
  value === null || typeof value === "string";
const completeSource = (value: unknown): value is CheckSource =>
  isRecord(value) &&
  fullCommit(value.head) &&
  fullCommit(value.tree) &&
  (value.base === null || fullCommit(value.base)) &&
  (value.mergeBase === null || fullCommit(value.mergeBase)) &&
  hash(value.worktreeDigest) &&
  hash(value.indexDigest) &&
  typeof value.dirty === "boolean" &&
  Number.isSafeInteger(value.untracked) &&
  Number(value.untracked) >= 0 &&
  value.coverage === "tracked-and-nonignored-untracked";
const sandboxContext = (value: unknown): value is CheckSandboxContext =>
  isRecord(value) &&
  (value.mode === "hermetic" || value.mode === "inherited") &&
  typeof value.scrubbedEnv === "boolean" &&
  typeof value.isolatedTempRoot === "boolean" &&
  (value.envKeysDigest === null || hash(value.envKeysDigest));
const recording = (value: unknown): value is CheckReceipt["recording"] =>
  isRecord(value) &&
  (value.state === "persisted" || value.state === "failed") &&
  optionalText(value.path);
const receiptCheck = (value: unknown): value is CheckReceipt["check"] =>
  value === null ||
  (isRecord(value) &&
    typeof value.id === "string" &&
    hash(value.commandDigest));
const runtime = (value: unknown): value is CheckReceipt["runtime"] =>
  isRecord(value) &&
  typeof value.bun === "string" &&
  typeof value.platform === "string" &&
  typeof value.arch === "string";
const route = (value: unknown): value is CheckReceipt["route"] =>
  value === undefined ||
  (isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.jobId === "string" &&
    typeof value.attemptId === "string");
const duration = (value: unknown): value is number | null =>
  value === null || (Number.isSafeInteger(value) && Number(value) >= 0);
const receiptObservation = (value: Record<string, unknown>): boolean =>
  isCheckReceiptObservation(value);
const completeReceipt = (value: unknown): value is CheckReceipt =>
  isRecord(value) &&
  receiptObservation(value) &&
  recording(value.recording) &&
  receiptCheck(value.check) &&
  optionalText(value.configBefore) &&
  optionalText(value.configAfter) &&
  (value.sourceBefore === null || completeSource(value.sourceBefore)) &&
  (value.sourceAfter === null || completeSource(value.sourceAfter)) &&
  runtime(value.runtime) &&
  route(value.route) &&
  (value.sandbox === undefined || sandboxContext(value.sandbox)) &&
  typeof value.startedAt === "string" &&
  duration(value.durationMs) &&
  optionalText(value.signal) &&
  typeof value.diagnostic === "string" &&
  value.cause === "unclassified";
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
    return completeReceipt(value) ? value : null;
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
    RUNTIME_FIELDS.some(
      (field) => receipt.runtime[field] !== capture.runtime[field]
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

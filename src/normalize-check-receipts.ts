import type { CheckReceipt, CheckSource } from "./check-types.ts";
import type {
  AdversarialCheckMetadata,
  CheckEvidence,
  CheckSandboxContext,
  CheckState,
  ProducerPolicy,
  TieredCheckEvidence,
  VerificationGate,
  VerificationTier,
} from "./evidence-types.ts";
import { VERIFICATION_GATES } from "./evidence-types.ts";

/**
 * A trusted caller's expectation, never read from the proposed checkout:
 * proposed code cannot choose which of its checks satisfies a gate.
 */
export interface CheckReceiptExpectation {
  /** The PR the caller collected these receipts for. */
  pullRequest: number;
  /** The declared check ID that satisfies each verification gate. */
  checks: Record<VerificationGate, string>;
  /** The verification producer and runtime the caller vouches for. */
  provenance: ProducerPolicy;
}

/** Why a receipt produced no evidence. */
export type CheckReceiptRejectionCode =
  | "malformed-receipt"
  | "route-unverified"
  | "repository-missing"
  | "repository-invalid"
  | "check-unmapped"
  | "source-missing"
  | "head-invalid"
  | "base-missing"
  | "base-invalid";

export interface CheckReceiptNormalization {
  checks: CheckEvidence[];
  /** `index` is the receipt's position in the supplied list. */
  rejected: { index: number; code: CheckReceiptRejectionCode }[];
}

const SOURCE_IDENTITY = [
  "head",
  "tree",
  "base",
  "worktreeDigest",
  "indexDigest",
] as const;

type Source = Pick<
  CheckSource,
  (typeof SOURCE_IDENTITY)[number] | "dirty" | "untracked"
>;

/** The receipt fields this operation reads; the rest are not validated here. */
type Receipt = Pick<
  CheckReceipt,
  | "admission"
  | "cancellation"
  | "completion"
  | "evidence"
  | "exitCode"
  | "finishedAt"
  | "outcome"
  | "receiptId"
  | "repository"
> & {
  check: Pick<NonNullable<CheckReceipt["check"]>, "id"> | null;
  durationMs?: number | null;
  recording: Pick<CheckReceipt["recording"], "state">;
  sandbox?: CheckSandboxContext;
  sourceAfter: Source | null;
  sourceBefore: Source | null;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isText = (value: unknown): value is string =>
  typeof value === "string" && value !== "";
/** The evaluator rejects a whole evaluation over an untrimmed identifier. */
const isTrimmedText = (value: unknown): value is string =>
  isText(value) && value.trim() === value;
const isRepository = (value: string) => /^[\w.-]+\/[\w.-]+$/u.test(value);
const isNullOr = (value: unknown, check: (item: unknown) => boolean) =>
  value === null || check(value);
const isOneOf = (value: unknown, choices: unknown[]) => choices.includes(value);
const isCommit = (value: unknown) =>
  typeof value === "string" && /^[\da-f]{40}$/u.test(value);

const isSource = (value: unknown): value is Source =>
  isRecord(value) &&
  isText(value.head) &&
  isText(value.tree) &&
  isNullOr(value.base, isText) &&
  isText(value.worktreeDigest) &&
  isText(value.indexDigest) &&
  typeof value.dirty === "boolean" &&
  typeof value.untracked === "number";

export const isCheckReceiptObservation = (value: unknown): value is Receipt =>
  isRecord(value) &&
  value.kind === "forge-check" &&
  value.schemaVersion === 1 &&
  isTrimmedText(value.receiptId) &&
  isRecord(value.recording) &&
  isOneOf(value.recording.state, ["persisted", "failed"]) &&
  isNullOr(value.repository, isText) &&
  isNullOr(value.check, (item) => isRecord(item) && isText(item.id)) &&
  isNullOr(value.sourceBefore, isSource) &&
  isNullOr(value.sourceAfter, isSource) &&
  isNullOr(value.finishedAt, isText) &&
  isOneOf(value.admission, ["not-started", "started", "unknown"]) &&
  isOneOf(value.completion, ["observed", "unknown"]) &&
  isOneOf(value.outcome, [
    "passed",
    "failed",
    "canceled",
    "not-run",
    "unknown",
  ]) &&
  isNullOr(value.exitCode, (item) => typeof item === "number") &&
  isOneOf(value.cancellation, ["SIGINT", "SIGTERM", null]) &&
  isOneOf(value.evidence, ["stable", "changed", "unknown"]);

/** `passed` needs every observation; anything less keeps its weaker meaning. */
const stateOf = (
  receipt: Receipt,
  before: Source,
  after: Source
): CheckState => {
  if (
    receipt.recording.state === "persisted" &&
    receipt.admission === "started" &&
    receipt.completion === "observed" &&
    receipt.outcome === "passed" &&
    receipt.exitCode === 0 &&
    receipt.evidence === "stable" &&
    receipt.cancellation === null &&
    receipt.finishedAt !== null &&
    SOURCE_IDENTITY.every((key) => before[key] === after[key]) &&
    // A dirty tree means the checked bytes are not the commit's.
    !before.dirty &&
    before.untracked === 0 &&
    !after.dirty &&
    after.untracked === 0
  ) {
    return "passed";
  }
  if (receipt.completion === "unknown" || receipt.outcome === "unknown") {
    return "unknown";
  }
  if (receipt.outcome === "canceled" || receipt.outcome === "failed") {
    return receipt.outcome;
  }
  return "incomplete";
};

const normalize = (
  receipt: unknown,
  expectation: CheckReceiptExpectation
): CheckEvidence[] | CheckReceiptRejectionCode => {
  if (!isCheckReceiptObservation(receipt)) {
    return "malformed-receipt";
  }
  if ("route" in receipt) {
    return "route-unverified";
  }
  const { check, receiptId, repository, sourceAfter, sourceBefore } = receipt;
  if (repository === null) {
    return "repository-missing";
  }
  if (!isRepository(repository)) {
    return "repository-invalid";
  }
  const gates = VERIFICATION_GATES.filter(
    (gate) => expectation.checks[gate] === check?.id
  );
  if (check === null || gates.length === 0) {
    return "check-unmapped";
  }
  if (sourceBefore === null || sourceAfter === null) {
    return "source-missing";
  }
  const { base, head } = sourceAfter;
  if (!isCommit(head)) {
    return "head-invalid";
  }
  if (base === null) {
    return "base-missing";
  }
  if (!isCommit(base)) {
    return "base-invalid";
  }
  const state = stateOf(receipt, sourceBefore, sourceAfter);
  // The subject is the receipt's own, so the evaluator catches a stale or
  // foreign receipt instead of this step relabelling it as current.
  return gates.map((name) => ({
    name,
    // Built field by field: a wider object from the caller must not leak keys
    // the evaluator would reject the whole evaluation for.
    provenance: {
      producer: expectation.provenance.producer,
      runId: receiptId,
      runtimeFingerprint: expectation.provenance.runtimeFingerprint,
    },
    state,
    subject: {
      baseSha: base,
      headSha: head,
      id: expectation.pullRequest,
      kind: "pull_request",
      repository,
    },
  }));
};

export interface TieredCheckReceiptMapping {
  checkId: string;
  id: string;
  tier: VerificationTier;
  adversarial?: AdversarialCheckMetadata;
}

export type TieredCheckReceiptSubjectExpectation =
  | { kind: "pull_request"; pullRequest: number }
  | { kind: "merge_group" };

export type TieredCheckReceiptExpectation = (
  | { pullRequest: number; subject?: undefined }
  | { pullRequest?: undefined; subject: TieredCheckReceiptSubjectExpectation }
) & {
  checks: TieredCheckReceiptMapping[];
  provenance: ProducerPolicy;
};

export interface TieredCheckReceiptNormalization {
  checks: TieredCheckEvidence[];
  rejected: { index: number; code: CheckReceiptRejectionCode }[];
}

const SANDBOX_KEYS = [
  "mode",
  "scrubbedEnv",
  "isolatedTempRoot",
  "envKeysDigest",
] as const;

const isSandboxContext = (value: unknown): value is CheckSandboxContext => {
  if (!isRecord(value)) {
    return false;
  }
  const keys = Object.keys(value);
  if (
    keys.length !== SANDBOX_KEYS.length ||
    !SANDBOX_KEYS.every((key) => Object.hasOwn(value, key))
  ) {
    return false;
  }
  if (
    !isOneOf(value.mode, ["hermetic", "inherited"]) ||
    typeof value.scrubbedEnv !== "boolean" ||
    typeof value.isolatedTempRoot !== "boolean"
  ) {
    return false;
  }
  const validDigest =
    value.envKeysDigest === null ||
    (typeof value.envKeysDigest === "string" &&
      /^[\da-f]{64}$/u.test(value.envKeysDigest));
  if (!validDigest) {
    return false;
  }
  return value.mode === "hermetic"
    ? value.scrubbedEnv &&
        value.isolatedTempRoot &&
        value.envKeysDigest !== null
    : !value.scrubbedEnv &&
        !value.isolatedTempRoot &&
        value.envKeysDigest === null;
};

const pickAdversarial = (
  adversarial: AdversarialCheckMetadata
): AdversarialCheckMetadata => ({
  ...(adversarial.seed === undefined ? {} : { seed: adversarial.seed }),
  ...(adversarial.runs === undefined ? {} : { runs: adversarial.runs }),
  ...(adversarial.mutationScore === undefined
    ? {}
    : { mutationScore: adversarial.mutationScore }),
  ...(adversarial.mutantsKilled === undefined
    ? {}
    : { mutantsKilled: adversarial.mutantsKilled }),
  ...(adversarial.mutantsTotal === undefined
    ? {}
    : { mutantsTotal: adversarial.mutantsTotal }),
});

const pullRequestSubject = (
  prId: unknown,
  repository: string,
  base: string,
  head: string
): TieredCheckEvidence["subject"] | null => {
  if (typeof prId !== "number" || !Number.isSafeInteger(prId) || prId < 1) {
    return null;
  }
  return {
    baseSha: base,
    headSha: head,
    id: prId,
    kind: "pull_request",
    repository,
  };
};

const tieredSubject = (
  expectation: TieredCheckReceiptExpectation,
  repository: string,
  base: string,
  head: string
): TieredCheckEvidence["subject"] | null => {
  if (
    expectation.subject !== undefined &&
    expectation.pullRequest !== undefined
  ) {
    return null;
  }
  if (expectation.subject !== undefined) {
    if (expectation.subject.kind === "merge_group") {
      return {
        baseSha: base,
        headSha: head,
        kind: "merge_group",
        repository,
      };
    }
    if (expectation.subject.kind !== "pull_request") {
      return null;
    }
    return pullRequestSubject(
      expectation.subject.pullRequest,
      repository,
      base,
      head
    );
  }
  return pullRequestSubject(expectation.pullRequest, repository, base, head);
};

const isValidTieredDuration = (rawDuration: unknown): boolean =>
  rawDuration === undefined ||
  rawDuration === null ||
  (typeof rawDuration === "number" &&
    Number.isSafeInteger(rawDuration) &&
    rawDuration >= 0);

const normalizeTiered = (
  receipt: unknown,
  expectation: TieredCheckReceiptExpectation
): TieredCheckEvidence[] | CheckReceiptRejectionCode => {
  if (!isCheckReceiptObservation(receipt)) {
    return "malformed-receipt";
  }
  if ("route" in receipt) {
    return "route-unverified";
  }
  const { check, receiptId, repository, sourceAfter, sourceBefore } = receipt;
  if (repository === null) {
    return "repository-missing";
  }
  if (!isRepository(repository)) {
    return "repository-invalid";
  }
  const mapped = expectation.checks.filter(
    (entry) => entry.checkId === check?.id
  );
  if (check === null || mapped.length === 0) {
    return "check-unmapped";
  }
  const rawDuration = receipt.durationMs;
  if (!isValidTieredDuration(rawDuration)) {
    return "malformed-receipt";
  }
  const rawSandbox = receipt.sandbox;
  if (rawSandbox !== undefined && !isSandboxContext(rawSandbox)) {
    return "malformed-receipt";
  }
  if (sourceBefore === null || sourceAfter === null) {
    return "source-missing";
  }
  const { base, head } = sourceAfter;
  if (!isCommit(head)) {
    return "head-invalid";
  }
  if (base === null) {
    return "base-missing";
  }
  if (!isCommit(base)) {
    return "base-invalid";
  }
  const subject = tieredSubject(expectation, repository, base, head);
  if (subject === null) {
    return "malformed-receipt";
  }
  const state = stateOf(receipt, sourceBefore, sourceAfter);
  const durationMs = typeof rawDuration === "number" ? rawDuration : undefined;

  return mapped.map((entry) => ({
    id: entry.id,
    provenance: {
      producer: expectation.provenance.producer,
      runId: receiptId,
      runtimeFingerprint: expectation.provenance.runtimeFingerprint,
    },
    state,
    subject,
    tier: entry.tier,
    ...(durationMs === undefined ? {} : { durationMs }),
    ...(rawSandbox === undefined
      ? {}
      : {
          sandbox: {
            envKeysDigest: rawSandbox.envKeysDigest,
            isolatedTempRoot: rawSandbox.isolatedTempRoot,
            mode: rawSandbox.mode,
            scrubbedEnv: rawSandbox.scrubbedEnv,
          },
        }),
    ...(entry.adversarial === undefined
      ? {}
      : { adversarial: pickAdversarial(entry.adversarial) }),
  }));
};

/**
 * Derives typed tiered verification evidence from `forge check` receipts,
 * preserving observed wall-clock duration and hermetic sandbox context.
 */
export const normalizeTieredCheckReceipts = (
  receipts: unknown[],
  expectation: TieredCheckReceiptExpectation
): TieredCheckReceiptNormalization => {
  const result: TieredCheckReceiptNormalization = { checks: [], rejected: [] };
  for (const [index, receipt] of receipts.entries()) {
    const outcome = normalizeTiered(receipt, expectation);
    if (typeof outcome === "string") {
      result.rejected.push({ code: outcome, index });
    } else {
      result.checks.push(...outcome);
    }
  }
  return result;
};

/**
 * Derives verification gate evidence from `forge check` receipts. Pure: it
 * validates receipt shape but does not authenticate who produced a receipt.
 * Duplicates pass through so the evaluator can block on them.
 */
export const normalizeCheckReceipts = (
  receipts: unknown[],
  expectation: CheckReceiptExpectation
): CheckReceiptNormalization => {
  const result: CheckReceiptNormalization = { checks: [], rejected: [] };
  for (const [index, receipt] of receipts.entries()) {
    const outcome = normalize(receipt, expectation);
    if (typeof outcome === "string") {
      result.rejected.push({ code: outcome, index });
    } else {
      result.checks.push(...outcome);
    }
  }
  return result;
};

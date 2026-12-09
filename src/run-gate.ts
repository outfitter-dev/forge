import path from "node:path";

import type {
  PullRequestCommentReads,
  PullRequestReads,
} from "./collect-pull-request-types.ts";
import { collectPullRequest } from "./collect-pull-request.ts";
import { evaluateEvidence } from "./evaluate-evidence.ts";
import { invalid } from "./evidence-validation-primitives.ts";
import { GATE_USAGE, parseGateArguments } from "./gate-arguments.ts";
import type { GateDocument, GateLedgerStop } from "./gate-document.ts";
import {
  acceptedFindingHistory,
  ingestFindingHistory,
} from "./gate-finding-history.ts";
import { readGateInputs } from "./gate-inputs.ts";
import { gateOutputDocument, gateOutputVersion } from "./gate-output.ts";
import type { GateOutputDocument } from "./gate-output.ts";
import type { GatePolicy } from "./gate-policy.ts";
import { gateReviewEvidence } from "./gate-review-evidence.ts";
import type { PullRequestFindingReads } from "./github-finding-observations.ts";
import {
  GitHubReadError,
  githubPullRequestReads,
} from "./github-pull-request-reads.ts";
import {
  normalizeCheckReceipts,
  normalizeTieredCheckReceipts,
} from "./normalize-check-receipts.ts";
import type { CheckReceiptRejectionCode } from "./normalize-check-receipts.ts";
import {
  captureReviewAdapterRegistry,
  registeredReviewAdapter,
  reviewAdapterRegistry,
} from "./review-adapter-registry.ts";
import type { ReviewAdapterRegistry } from "./review-collection-types.ts";
import { ReviewLedgerError } from "./review-ledger-entry.ts";
import {
  readReviewLedger,
  replaceReviewLedger,
} from "./review-ledger-store.ts";

/** The longest one request to GitHub may take. */
const REQUEST_TIMEOUT_MS = 15_000;
/** The most pages one REST list may span. */
const MAX_REST_PAGES = 50;
/** The most review-thread pages one pass may read. */
const MAX_THREAD_PAGES = 50;
/** The most issue-comment pages one collection pass may read. */
const MAX_COMMENT_PAGES = 50;

export interface GateInvocation {
  /** The arguments after `gate`. */
  args: string[];
  /** Relative input files resolve against it, and state must be outside it. */
  cwd: string;
  /** The token is read from `FORGE_GITHUB_TOKEN` here and from nowhere else. */
  env: Record<string, string | undefined>;
  /** Trusted code may supply additional registered adapters. The CLI uses its installed registry. */
  adapterRegistry?: ReviewAdapterRegistry;
}

const FRAME = { kind: "forge-gate", schemaVersion: 2 } as const;

/** Carries a ledger refusal out of the flow. It never leaves this module. */
class LedgerStoppedError extends Error {
  readonly stop: GateLedgerStop;

  constructor(stop: GateLedgerStop) {
    super(stop.code);
    this.name = "LedgerStoppedError";
    this.stop = stop;
  }
}

/** A ledger refusal keeps its fixed code. Its message can name a file, so it is dropped. */
const ledgerStep = async <T>(
  stage: GateLedgerStop["stage"],
  work: () => Promise<T>
): Promise<T> => {
  try {
    return await work();
  } catch (error) {
    if (error instanceof ReviewLedgerError) {
      throw new LedgerStoppedError({ code: error.code, stage });
    }
    throw error;
  }
};

/**
 * The same reads, remembering the code and status of the first failure one of
 * them throws. The collector reports every thrown read as `read-failed`, so
 * without this an outage could not be told from a page bound that is too small.
 */
const remembering = (
  reads: PullRequestReads & PullRequestCommentReads & PullRequestFindingReads
) => {
  let failure: { code: GitHubReadError["code"]; status: number | null } | null =
    null;
  const watch = async <T>(read: () => Promise<T>): Promise<T> => {
    try {
      return await read();
    } catch (error) {
      if (failure === null && error instanceof GitHubReadError) {
        failure = { code: error.code, status: error.status };
      }
      throw error;
    }
  };
  const threadComments = reads.scopedThreadComments?.bind(reads);
  const watched: PullRequestReads &
    PullRequestCommentReads &
    PullRequestFindingReads = {
    issueComments: (cursor) => watch(() => reads.issueComments(cursor)),
    pullRequest: () => watch(() => reads.pullRequest()),
    reviewThreads: (cursor) => watch(() => reads.reviewThreads(cursor)),
    reviews: () => watch(() => reads.reviews()),
    scopedReviewThreads: (cursor) =>
      watch(() => reads.scopedReviewThreads(cursor)),
    scopedReviews: (cursor) => watch(() => reads.scopedReviews(cursor)),
    timeline: () => watch(() => reads.timeline()),
    ...(threadComments === undefined
      ? {}
      : {
          scopedThreadComments: (threadId: string, cursor: string | null) =>
            watch(() => threadComments(threadId, cursor)),
        }),
  };
  return { failure: () => failure, reads: watched };
};

const mergeRejectedReceipts = (
  receiptCount: number,
  legacyRejected: { index: number; code: CheckReceiptRejectionCode }[],
  tieredRejected: { index: number; code: CheckReceiptRejectionCode }[]
): { index: number; code: CheckReceiptRejectionCode }[] => {
  const legacyByIndex = new Map(
    legacyRejected.map((item) => [item.index, item.code])
  );
  const tieredByIndex = new Map(
    tieredRejected.map((item) => [item.index, item.code])
  );
  const merged: { index: number; code: CheckReceiptRejectionCode }[] = [];
  for (let index = 0; index < receiptCount; index += 1) {
    const legacyCode = legacyByIndex.get(index);
    const tieredCode = tieredByIndex.get(index);
    if (legacyCode !== undefined && legacyCode !== "check-unmapped") {
      merged.push({ code: legacyCode, index });
    } else if (tieredCode !== undefined && tieredCode !== "check-unmapped") {
      merged.push({ code: tieredCode, index });
    } else if (
      legacyCode === "check-unmapped" &&
      tieredCode === "check-unmapped"
    ) {
      merged.push({ code: "check-unmapped", index });
    }
  }
  return merged;
};

const normalizeGateReceipts = (
  receipts: unknown[],
  policy: GatePolicy,
  pullRequest: number
) => {
  const legacyReceipts = normalizeCheckReceipts(receipts, {
    checks: policy.checks,
    provenance: policy.evidence.verification,
    pullRequest,
  });
  if (policy.tieredChecks === undefined) {
    return {
      checks: legacyReceipts.checks,
      rejected: legacyReceipts.rejected,
      tieredField: {},
    };
  }
  const tieredReceipts = normalizeTieredCheckReceipts(receipts, {
    checks: policy.tieredChecks,
    provenance: policy.evidence.verification,
    pullRequest,
  });
  return {
    checks: legacyReceipts.checks,
    rejected: mergeRejectedReceipts(
      receipts.length,
      legacyReceipts.rejected,
      tieredReceipts.rejected
    ),
    tieredField: { tieredChecks: tieredReceipts.checks },
  };
};

const gate = async ({
  args,
  cwd,
  env,
  adapterRegistry = reviewAdapterRegistry,
}: GateInvocation): Promise<GateDocument> => {
  const adapters = captureReviewAdapterRegistry(adapterRegistry);
  const parsed = parseGateArguments(args);
  if (!parsed.valid) {
    return {
      ...FRAME,
      issues: parsed.issues,
      status: "invalid-input",
      usage: GATE_USAGE,
    };
  }
  const read = await readGateInputs(parsed.arguments, env, cwd, adapters);
  if (!read.valid) {
    return { ...FRAME, issues: read.issues, status: "invalid-input" };
  }
  const { pullRequest, repository, runId, state } = parsed.arguments;
  const { policy, receipts, reviewEvidence, token } = read.inputs;
  const location = {
    directory: path.join(path.resolve(state), "review-ledger"),
    pullRequest,
    repository,
  };
  // The machine's clock, read once, as a whole-second UTC time.
  const now = `${new Date().toISOString().slice(0, 19)}Z`;
  const entry = await ledgerStep("ledger-read", () =>
    readReviewLedger({ ...location, now })
  );
  const github = remembering(
    githubPullRequestReads({
      // Looked up now, when the command runs, not when this module loads.
      fetch: globalThis.fetch,
      maxPages: MAX_REST_PAGES,
      pullRequest,
      repository,
      timeoutMs: REQUEST_TIMEOUT_MS,
      token,
    })
  );
  const suppliedFindings =
    policy.findingSources === undefined
      ? acceptedFindingHistory(reviewEvidence)
      : null;
  const reviewAdapters = policy.reviewAdapters.map((adoption) => {
    const definition =
      registeredReviewAdapter(adapters, adoption.adapter) ??
      invalid("gatePolicy.reviewAdapters.adapter", "adapter is not installed");
    return definition.configure(
      adoption,
      policy.evidence,
      runId,
      MAX_COMMENT_PAGES,
      suppliedFindings
    );
  });
  const collection = await collectPullRequest(
    {
      // Passing the policy's label is what adopts the collector's rule for
      // `mergeAuthorized`; a policy without one was refused above.
      ...(reviewAdapters.length === 0 ? {} : { reviewAdapters }),
      ...(policy.findingSources === undefined
        ? {}
        : { findingSources: policy.findingSources }),
      holdLabel: policy.mergeAuthorization.holdLabel,
      ledger: entry,
      maxThreadPages: MAX_THREAD_PAGES,
      provenance: {
        producer: policy.evidence.collector.producer,
        runId,
        runtimeFingerprint: policy.evidence.collector.runtimeFingerprint,
      },
      pullRequest,
      repository,
    },
    github.reads,
    adapters
  );
  if (collection.status !== "collected") {
    return {
      ...FRAME,
      // Field by field: only the collector's fixed codes, whatever else a
      // failure may come to hold.
      collection: {
        reason: collection.reason,
        status: collection.status,
        ...("path" in collection ? { path: collection.path } : {}),
      },
      read: github.failure(),
      stage: "collection",
      status: "not-collected",
    };
  }
  const { expectedRevision } = parsed.arguments;
  if (expectedRevision !== null) {
    const { subject } = collection.evidence;
    if (subject.headSha !== expectedRevision.headSha) {
      return {
        ...FRAME,
        code: "head-mismatch",
        stage: "subject",
        status: "not-collected",
      };
    }
    if (subject.baseSha !== expectedRevision.baseSha) {
      return {
        ...FRAME,
        code: "base-mismatch",
        stage: "subject",
        status: "not-collected",
      };
    }
  }
  if (policy.findingSources === undefined) {
    collection.ledger.reviewFindings = ingestFindingHistory(
      collection.ledger.reviewFindings,
      suppliedFindings
    );
  }
  if (
    collection.reviewAdapters !== undefined &&
    !collection.reviewAdapters.reviewFindings.recorded
  ) {
    collection.ledger.reviewFindings.recorded = false;
  }
  // Evidence from a collection whose ledger was not stored must not be
  // evaluated: its bindings and its snapshot would be recorded nowhere.
  const stored = await ledgerStep("ledger-store", () =>
    replaceReviewLedger(location, entry, collection.ledger)
  );
  if (stored !== "stored") {
    return {
      ...FRAME,
      code: "conflict",
      stage: "ledger-store",
      status: "not-collected",
    };
  }
  const { checks, rejected, tieredField } = normalizeGateReceipts(
    receipts,
    policy,
    pullRequest
  );
  const evaluation = evaluateEvidence(
    {
      event: "pull_request",
      pullRequest: {
        ...collection.evidence,
        ...gateReviewEvidence(
          collection.ledger.reviewFindings,
          collection.reviewAdapters === undefined
            ? undefined
            : { ...collection.reviewAdapters, reviewLadder: null },
          reviewEvidence,
          policy.findingSources !== undefined
        ),
        checks,
        ...tieredField,
      },
      schemaVersion: 2,
    },
    policy.evidence
  );
  if (evaluation.status === "invalid") {
    // Of what the evaluator is given, only the policy's evidence part and the
    // review evidence were not checked here, so its issues are about those.
    return { ...FRAME, issues: evaluation.issues, status: "invalid-input" };
  }
  const { subject } = collection.evidence;
  return {
    ...FRAME,
    ...(collection.reviewAdapters === undefined
      ? {}
      : {
          reviewAdapters: {
            adapters: collection.reviewAdapters.adapters,
            exhausted: collection.reviewAdapters.exhausted,
            reason: collection.reviewAdapters.reason,
          },
        }),
    ...(collection.findingSources === undefined
      ? {}
      : { findingSources: collection.findingSources }),
    eligible: evaluation.eligible,
    evaluation,
    rejectedReceipts: rejected,
    runId,
    status: "evaluated",
    subject: {
      baseSha: subject.baseSha,
      headSha: subject.headSha,
      pullRequest: subject.id,
      repository: subject.repository,
    },
  };
};

/**
 * Answers, for one pull request, whether it passes Forge's six gates. It reads
 * the review ledger, collects the pull request from GitHub, stores the ledger,
 * joins the receipts and review evidence it is given, and evaluates. It reads
 * the clock, the named files and GitHub, and writes only the ledger entry: it
 * posts nothing, merges nothing and enforces nothing.
 *
 * It never rejects. An unexpected failure anywhere is `not-collected` at stage
 * `internal`, with nothing from the failure in the document.
 */
export const runGate = async (
  invocation: GateInvocation
): Promise<GateOutputDocument> => {
  const outputVersion = gateOutputVersion(invocation.args);
  let document: GateDocument;
  try {
    document = await gate(invocation);
  } catch (error) {
    document =
      error instanceof LedgerStoppedError
        ? { ...FRAME, ...error.stop, status: "not-collected" }
        : { ...FRAME, stage: "internal", status: "not-collected" };
  }
  return gateOutputDocument(document, outputVersion);
};

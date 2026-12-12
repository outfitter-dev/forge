import type { PullRequestCodexReviewConfig } from "./collect-pull-request-types.ts";
import type { ReviewerPolicy, ReviewFindingLedger } from "./evidence-types.ts";
import {
  count,
  choice,
  invalid,
  object,
  text,
} from "./evidence-validation-primitives.ts";
import type { GatePolicy } from "./gate-policy.ts";
import { agentReviewPolicy } from "./validate-agent-review.ts";

const INDEPENDENCE =
  "separate-hosted-invocation-without-inherited-author-context";

export interface GateCodexReviewPolicy {
  reviewer: string;
  botAccountId: number;
  findingHistory: "codex-only" | "supplied-global-ledger";
  independence: null | {
    id: string;
    policyRevision: string;
    statement: typeof INDEPENDENCE;
  };
}

const eligibleReviewer = (
  name: string,
  evidence: GatePolicy["evidence"],
  path = "gatePolicy.codexReview.reviewer"
): Extract<ReviewerPolicy, { rung: "hosted" }> => {
  agentReviewPolicy(evidence.agentReview, "gatePolicy.evidence.agentReview");
  const policy = evidence.agentReview;
  const reviewer = policy.reviewers.find((entry) => entry.reviewer === name);
  if (reviewer?.rung !== "hosted") {
    return invalid(path, "expected exactly one eligible hosted reviewer");
  }
  return reviewer;
};

/** A distinct explicit collector-policy statement, scoped to the wrapper's repository and reviewer. */
export const parseGateCodexReviewPolicy = (
  value: unknown,
  evidence: GatePolicy["evidence"],
  path = "gatePolicy.codexReview",
  reviewerPath = `${path}.reviewer`
): GateCodexReviewPolicy => {
  agentReviewPolicy(evidence.agentReview, "gatePolicy.evidence.agentReview");
  const source = object(value, path, [
    "reviewer",
    "botAccountId",
    "independence",
    "findingHistory",
  ]);
  const reviewer = text(source.reviewer, reviewerPath);
  eligibleReviewer(reviewer, evidence, reviewerPath);
  count(source.botAccountId, `${path}.botAccountId`);
  if (source.botAccountId === 0) {
    invalid(`${path}.botAccountId`, "expected a positive account ID");
  }
  const { findingHistory } = source;
  choice(findingHistory, `${path}.findingHistory`, [
    "codex-only",
    "supplied-global-ledger",
  ] as const);
  let independence: GateCodexReviewPolicy["independence"] = null;
  if (source.independence !== null) {
    const claim = object(source.independence, `${path}.independence`, [
      "id",
      "policyRevision",
      "statement",
    ]);
    if (claim.statement !== INDEPENDENCE) {
      invalid(
        `${path}.independence.statement`,
        "expected the explicit hosted independence statement"
      );
    }
    independence = {
      id: text(claim.id, `${path}.independence.id`),
      policyRevision: text(
        claim.policyRevision,
        `${path}.independence.policyRevision`
      ),
      statement: INDEPENDENCE,
    };
  }
  return {
    botAccountId: source.botAccountId,
    findingHistory,
    independence,
    reviewer,
  };
};

export const gateCodexCollection = (
  policy: GatePolicy,
  runId: string,
  maxCommentPages: number,
  supplied: ReviewFindingLedger | null = null
): PullRequestCodexReviewConfig | undefined => {
  const configured = policy.reviewAdapters.find(
    (entry) => entry.adapter === "codex-github"
  )?.configuration;
  if (configured === undefined) {
    return undefined;
  }
  const parsed = parseGateCodexReviewPolicy(configured, policy.evidence);
  const reviewer = eligibleReviewer(parsed.reviewer, policy.evidence);
  return {
    attestation:
      parsed.independence === null
        ? null
        : {
            botAccountId: parsed.botAccountId,
            id: parsed.independence.id,
            policyRevision: parsed.independence.policyRevision,
            repository: policy.evidence.repository,
            reviewer: parsed.reviewer,
          },
    botAccountId: parsed.botAccountId,
    findingsComplete:
      parsed.findingHistory === "codex-only" || supplied?.recorded === true,
    issuer: {
      producer: reviewer.producer,
      runId,
      runtimeFingerprint: reviewer.runtimeFingerprint,
    },
    maxCommentPages,
    reviewer,
  };
};

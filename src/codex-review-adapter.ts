import { parseCodexReviewConfiguration } from "./codex-review-configuration.ts";
import { codexReviewEvidence } from "./codex-review-evidence.ts";
import { parseCodexSummary } from "./codex-summary.ts";
import {
  choice,
  count,
  invalid,
  object,
} from "./evidence-validation-primitives.ts";
import { parseGateCodexReviewPolicy } from "./gate-codex-policy.ts";
import { readIssueComments } from "./github-issue-comments.ts";
import type { GitHubIssueComment } from "./github-pull-request-types.ts";
import { isRecord } from "./github-response.ts";
import type {
  ReviewAdapterDefinition,
  ReviewCollectionConfiguration,
} from "./review-collection-types.ts";
import { agentReviewPolicy } from "./validate-agent-review.ts";

const actor = (value: unknown): boolean =>
  value === null ||
  (isRecord(value) &&
    Number.isSafeInteger(value.id) &&
    typeof value.login === "string" &&
    typeof value.type === "string");

const comments = (value: unknown): value is GitHubIssueComment[] =>
  Array.isArray(value) &&
  value.every(
    (comment) =>
      isRecord(comment) &&
      Number.isSafeInteger(comment.id) &&
      typeof comment.nodeId === "string" &&
      typeof comment.nativeRef === "string" &&
      typeof comment.body === "string" &&
      actor(comment.author) &&
      actor(comment.editor) &&
      typeof comment.updatedAt === "string" &&
      (comment.lastEditedAt === null ||
        typeof comment.lastEditedAt === "string")
  );

const adapterOptions = (config: ReviewCollectionConfiguration) => {
  const source = object(config.configuration, "codexReview.configuration", [
    "attestation",
    "botAccountId",
    "findingHistory",
    "maxCommentPages",
  ]);
  count(source.botAccountId, "codexReview.configuration.botAccountId");
  count(source.maxCommentPages, "codexReview.configuration.maxCommentPages");
  if (source.botAccountId === 0 || source.maxCommentPages === 0) {
    return invalid("codexReview.configuration", "expected positive bounds");
  }
  const { findingHistory } = source;
  if (findingHistory !== undefined) {
    choice(findingHistory, "codexReview.configuration.findingHistory", [
      "adapter-only",
      "supplied-global-ledger",
    ] as const);
  }
  const parsed = parseCodexReviewConfiguration({
    attestation: source.attestation,
    botAccountId: source.botAccountId,
    issuer: config.issuer,
    reviewer: config.reviewer,
  });
  return {
    ...parsed,
    findingHistory: findingHistory ?? null,
    maxCommentPages: source.maxCommentPages,
  };
};

export const codexReviewAdapter: ReviewAdapterDefinition = {
  configure: (entry, evidence, runId, maxPages, supplied) => {
    const adopted = parseGateCodexReviewPolicy(entry.configuration, evidence);
    const { agentReview } = evidence;
    agentReviewPolicy(agentReview, "gatePolicy.evidence.agentReview");
    const reviewer = agentReview.reviewers.find(
      (item) => item.reviewer === entry.reviewer
    );
    if (reviewer?.rung !== "hosted") {
      return invalid(
        "gatePolicy.reviewAdapters.reviewer",
        "expected an eligible hosted reviewer"
      );
    }
    return {
      adapter: entry.adapter,
      configuration: {
        attestation:
          adopted.independence === null
            ? null
            : {
                botAccountId: adopted.botAccountId,
                id: adopted.independence.id,
                policyRevision: adopted.independence.policyRevision,
                repository: evidence.repository,
                reviewer: entry.reviewer,
              },
        botAccountId: adopted.botAccountId,
        findingHistory:
          adopted.findingHistory === "codex-only"
            ? "adapter-only"
            : adopted.findingHistory,
        maxCommentPages: maxPages,
      },
      findingsComplete:
        adopted.findingHistory === "codex-only" || supplied?.recorded === true,
      issuer: {
        producer: reviewer.producer,
        runId,
        runtimeFingerprint: reviewer.runtimeFingerprint,
      },
      reviewer,
    };
  },
  normalize: (config, observation, input) => {
    const configured = adapterOptions(config);
    const observed = observation ?? [];
    if (!comments(observed)) {
      return invalid("codexReview.observation", "expected issue comments");
    }
    const result = codexReviewEvidence({
      attestation: configured.attestation,
      botAccountId: configured.botAccountId,
      findingSourcesOwnHistory: input.findingSources !== undefined,
      findings: input.findings,
      findingsComplete: config.findingsComplete,
      issuer: config.issuer,
      reviewer: configured.reviewer,
      servedAt: input.servedAt,
      snapshot: input.snapshot,
      subject: input.subject,
      summary: parseCodexSummary(observed, configured.botAccountId),
      threads: input.reviewThreads,
    });
    const [attempt] = result.agentReviews;
    const malformed =
      result.observations.summary.reason !== null &&
      result.observations.summary.reason !== "summary-missing";
    let state: "passed" | "failed" | "pending" | "unavailable" | "unreadable" =
      malformed ? "unreadable" : "unavailable";
    if (attempt.state === "completed") {
      state = attempt.verdict === "passed" ? "passed" : "failed";
    }
    if (attempt.state === "pending") {
      state = "pending";
    }
    return {
      ...result,
      observations: {
        ...result.observations,
        findingHistory: configured.findingHistory,
      },
      state,
    };
  },
  observe: (config, reads) => {
    if (typeof reads.issueComments !== "function") {
      return Promise.reject(new Error("comment-read-missing"));
    }
    const configured = adapterOptions(config);
    return readIssueComments(
      { issueComments: reads.issueComments.bind(reads) },
      configured.maxCommentPages
    );
  },
  parsePolicy: (value, reviewer, evidence, path) => {
    const config = object(value, path, [
      "botAccountId",
      "findingHistory",
      "independence",
    ]);
    const { findingHistory } = config;
    if (
      findingHistory !== "adapter-only" &&
      findingHistory !== "supplied-global-ledger"
    ) {
      invalid(
        `${path}.findingHistory`,
        "expected adapter-only or supplied-global-ledger"
      );
    }
    return parseGateCodexReviewPolicy(
      {
        ...config,
        findingHistory:
          findingHistory === "adapter-only" ? "codex-only" : findingHistory,
        reviewer,
      },
      evidence,
      path,
      path.replace(/\.configuration$/u, ".reviewer")
    );
  },
  validate: (config) => {
    adapterOptions(config);
  },
};

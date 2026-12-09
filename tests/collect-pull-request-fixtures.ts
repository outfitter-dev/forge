import { collectPullRequest, evaluateEvidence } from "../src/index.ts";
import type {
  CollectedPullRequestEvidence,
  GateName,
  PullRequestCollectionRequest,
  PullRequestCollectionResult,
  PullRequestReads,
  ReviewLedgerEntry,
} from "../src/index.ts";
import { passingPrV2, policyV2 } from "./agent-review-fixtures.ts";
import { at, provenance, REPOSITORY } from "./evidence-fixtures.ts";
import {
  BASE,
  HEAD,
  pullRequestResponse,
  reviewRequestedEvent,
  reviewResponse,
  threadPageResponse,
} from "./github-fixtures.ts";

export const OTHER = "c".repeat(40);
export const BEFORE = "2026-01-01T00:00:00Z";
export const EARLY = "2026-01-01T00:05:00Z";
export const APPROVED = "2026-01-01T00:10:00Z";
export const READ = "2026-01-01T01:00:00Z";
export const HOLD = "forge:hold";
export const REVIEWER = "reviewer (user 7)";
/** Shaped like a credential, so a leak into a result is easy to see. */
export const SECRET = "ghp_0123456789abcdefghijklmnopqrstuvwxyz";

/** What one pass of reads is answered with, as raw responses. */
export interface Pass {
  pullRequest: unknown;
  reviews: unknown;
  servedAt: string;
  /** Review-thread pages in order; see `pages`. */
  threads: unknown[];
  timeline: unknown;
}

export const pr = (overrides: Record<string, unknown> = {}) =>
  pullRequestResponse({
    requested_reviewers: [],
    requested_teams: [],
    ...overrides,
  });

export const baseAt = (sha: string, repository = REPOSITORY) => ({
  ref: "main",
  repo: { full_name: repository, id: 100 },
  sha,
});

/** Thread pages chained by cursor: page N is asked for with `cursor-N`. */
export const pages = (...resolved: unknown[][]): unknown[] =>
  resolved.map((page, index) =>
    threadPageResponse(
      page,
      index + 1 < resolved.length
        ? { endCursor: `cursor-${index + 1}`, hasNextPage: true }
        : { endCursor: null, hasNextPage: false },
      `page-${index}`
    )
  );

export const pass = (overrides: Partial<Pass> = {}): Pass => ({
  pullRequest: pr(),
  reviews: [],
  servedAt: READ,
  threads: pages([]),
  timeline: [],
  ...overrides,
});

/** The reviewer was asked and approved the head. */
export const approvedPass = (overrides: Partial<Pass> = {}): Pass =>
  pass({
    reviews: [reviewResponse({ submitted_at: APPROVED })],
    timeline: [reviewRequestedEvent()],
    ...overrides,
  });

/**
 * Reads answered from scripted passes, recording the order they are made in.
 * The nth call of a read is answered from the nth pass, and any later call
 * from the last one.
 */
export const scripted = (first: Pass, second: Pass = first) => {
  const calls: string[] = [];
  const passes = [first, second];
  const made = { pullRequest: 0, reviews: 0, threads: 0, timeline: 0 };
  const answer = (read: keyof typeof made): Pass => {
    const current = at(passes, Math.min(made[read], passes.length - 1));
    made[read] += 1;
    return current;
  };
  let paging = first;
  const reads: PullRequestReads = {
    pullRequest: () => {
      calls.push("pullRequest");
      const { pullRequest: body, servedAt } = answer("pullRequest");
      return Promise.resolve({ body, servedAt });
    },
    reviewThreads: (cursor) => {
      calls.push(`threads:${cursor}`);
      if (cursor === null) {
        paging = answer("threads");
      }
      const page = cursor === null ? 0 : Number(cursor.slice("cursor-".length));
      return Promise.resolve(paging.threads[page]);
    },
    reviews: () => {
      calls.push("reviews");
      return Promise.resolve(answer("reviews").reviews);
    },
    timeline: () => {
      calls.push("timeline");
      return Promise.resolve(answer("timeline").timeline);
    },
  };
  return { calls, reads };
};

export const ledger = (
  overrides: Partial<ReviewLedgerEntry> = {}
): ReviewLedgerEntry => ({
  observedRevision: null,
  requiredReviewers: [],
  reviewBindings: {},
  ...overrides,
});

/** A ledger that saw this head and base before the approval was submitted. */
export const snapshot = () =>
  ledger({
    observedRevision: { baseSha: BASE, headSha: HEAD, observedAt: BEFORE },
  });

export const request = (
  overrides: Partial<PullRequestCollectionRequest> = {}
): PullRequestCollectionRequest => ({
  holdLabel: HOLD,
  ledger: ledger(),
  maxThreadPages: 5,
  provenance: provenance("collector"),
  pullRequest: 12,
  repository: REPOSITORY,
  ...overrides,
});

export const collect = (
  first: Pass,
  second?: Pass,
  overrides?: Partial<PullRequestCollectionRequest>
) => collectPullRequest(request(overrides), scripted(first, second).reads);

export const collected = (result: PullRequestCollectionResult) => {
  if (result.status !== "collected") {
    throw new Error(`collection stopped: ${result.status}`);
  }
  return result;
};

/** The real evaluator, given the collection beside passing version 2 evidence. */
export const evaluate = (evidence: CollectedPullRequestEvidence) => {
  const evaluated = evaluateEvidence(
    {
      event: "pull_request",
      pullRequest: { ...passingPrV2(12), ...evidence },
      schemaVersion: 2,
    },
    policyV2()
  );
  if (evaluated.status !== "evaluated") {
    throw new Error("fixture was not evaluated");
  }
  return {
    eligible: evaluated.eligible,
    gate: (name: GateName) => {
      const decision = evaluated.gates.find((item) => item.name === name);
      return {
        conclusion: decision?.conclusion,
        paths: decision?.reasons.map((item) => item.path),
      };
    },
  };
};

export const FIRST_PASS = [
  "reviews",
  "pullRequest",
  "timeline",
  "threads:null",
];
export const SECOND_PASS = [
  "pullRequest",
  "reviews",
  "timeline",
  "threads:null",
];

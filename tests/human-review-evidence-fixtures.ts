import { humanReviewEvidence } from "../src/human-review-evidence.ts";
import type { HumanReviewInput } from "../src/human-review-evidence.ts";
import { evaluateEvidence } from "../src/index.ts";
import type { HumanReviewEvidence } from "../src/index.ts";
import {
  parsePullRequest,
  parseReviews,
} from "../src/parse-github-pull-request.ts";
import type {
  CanonicalReviewLedgerEntry,
  RequiredReviewer,
} from "../src/review-ledger.ts";
import {
  passingFacts,
  passingPr,
  policy,
  REPOSITORY,
} from "./evidence-fixtures.ts";
import {
  actorResponse,
  BASE,
  HEAD,
  pullRequestResponse,
  reviewResponse,
} from "./github-fixtures.ts";

export const OTHER = "c".repeat(40);
export const BEFORE = "2026-01-01T00:00:00Z";
export const AFTER = "2026-01-01T00:10:00Z";
export const LATER = "2026-01-01T00:20:00Z";
export const READ = "2026-01-01T01:00:00Z";
export const EARLY = "2026-01-01T00:05:00Z";
export const BETWEEN = "2026-01-01T00:15:00Z";
export const PAST = "2026-01-01T00:30:00Z";

export const user = (login = "reviewer", id = 7): RequiredReviewer => ({
  id,
  kind: "user",
  login,
});

export const team = (slug = "maintainers", id = 31): RequiredReviewer => ({
  id,
  kind: "team",
  slug,
});

export const pullRequest = (overrides: Record<string, unknown> = {}) =>
  parsePullRequest(
    pullRequestResponse({
      requested_reviewers: [],
      requested_teams: [],
      ...overrides,
    })
  );

export const reviews = (...overrides: Record<string, unknown>[]) =>
  parseReviews(overrides.map((item) => reviewResponse(item)));

export const ledger = (
  overrides: Partial<CanonicalReviewLedgerEntry> = {}
): CanonicalReviewLedgerEntry => ({
  observedRevision: null,
  requiredReviewers: [],
  reviewBindings: {},
  reviewFindings: { findings: [], recorded: false },
  ...overrides,
});

export const observed = (
  observedAt = BEFORE,
  headSha = HEAD,
  baseSha = BASE
) => ({
  baseSha,
  headSha,
  observedAt,
});

export const evidence = (input: Partial<HumanReviewInput> = {}) =>
  humanReviewEvidence({
    baseChanges: [],
    ledger: ledger(),
    pullRequest: pullRequest(),
    pullRequestReadAt: READ,
    repository: REPOSITORY,
    requests: [],
    reviews: [],
    ...input,
  });

export const approvedAt = (
  baseSha: string,
  reviewer = "reviewer (user 7)"
): HumanReviewEvidence => ({
  reviewer,
  state: "approved",
  subject: {
    baseSha,
    headSha: HEAD,
    id: 12,
    kind: "pull_request",
    repository: REPOSITORY,
  },
});

export const TIED = [
  { id: 9, submitted_at: AFTER },
  { id: 1, state: "DISMISSED", submitted_at: AFTER },
  { id: 2, state: "CHANGES_REQUESTED", submitted_at: AFTER },
];

export const humanGate = (
  result: ReturnType<typeof evidence>,
  headSha = HEAD
) => {
  const evaluated = evaluateEvidence(
    {
      ...passingFacts(),
      pullRequest: {
        ...passingPr(12, headSha),
        assignments: result.assignments,
        humanReviews: result.humanReviews,
      },
    },
    policy()
  );
  if (evaluated.status !== "evaluated") {
    throw new Error("fixture was not evaluated");
  }
  return evaluated.gates.find((gate) => gate.name === "human-review");
};

export const assigned = () =>
  pullRequest({ requested_reviewers: [actorResponse()] });

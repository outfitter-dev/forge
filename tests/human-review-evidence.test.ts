import { expect, test } from "bun:test";

import { HumanReviewError } from "../src/human-review-evidence.ts";
import {
  parseBaseChanges,
  parseReviewRequests,
} from "../src/parse-github-pull-request.ts";
import { at, REPOSITORY } from "./evidence-fixtures.ts";
import {
  actorResponse,
  BASE,
  HEAD,
  reviewRequestedEvent,
  teamResponse,
} from "./github-fixtures.ts";
import {
  AFTER,
  approvedAt,
  assigned,
  BEFORE,
  evidence,
  humanGate,
  LATER,
  ledger,
  observed,
  OTHER,
  pullRequest,
  reviews,
  team,
  TIED,
  user,
} from "./human-review-evidence-fixtures.ts";

test("a request that left the pull request is still required", () => {
  const result = evidence({
    requests: parseReviewRequests([reviewRequestedEvent()]),
  });
  expect(result.assignments).toEqual({
    recorded: true,
    requiredReviewers: ["reviewer (user 7)"],
  });
  expect(result.ledger.requiredReviewers).toEqual([user()]);
});

test("the ledger keeps a requirement that GitHub no longer shows", () => {
  const result = evidence({
    ledger: ledger({ requiredReviewers: [user("earlier", 5)] }),
    pullRequest: pullRequest({ requested_reviewers: [actorResponse()] }),
  });
  expect(result.assignments.requiredReviewers).toEqual([
    "earlier (user 5)",
    "reviewer (user 7)",
  ]);
  expect(result.ledger.requiredReviewers).toEqual([user("earlier", 5), user()]);
});

test("a team request stays an unsatisfied requirement of its own", () => {
  const result = evidence({
    pullRequest: pullRequest({ requested_teams: [teamResponse()] }),
    requests: parseReviewRequests([
      reviewRequestedEvent({
        requested_reviewer: undefined,
        requested_team: teamResponse("security", 32),
      }),
    ]),
    reviews: reviews({}),
  });
  expect(result.assignments.requiredReviewers).toEqual([
    "maintainers (team 31)",
    "security (team 32)",
  ]);
  expect(result.ledger.requiredReviewers).toEqual([
    team(),
    team("security", 32),
  ]);
  expect(result.humanReviews.map((review) => review.reviewer)).toEqual([
    "reviewer (user 7)",
  ]);
});

test("a requested bot is not a required human reviewer", () => {
  const result = evidence({
    pullRequest: pullRequest({
      requested_reviewers: [actorResponse("review-bot", 50, "Bot")],
    }),
  });
  expect(result.assignments.requiredReviewers).toEqual([]);
});

test("reviews by the author or by a bot are not human review evidence", () => {
  const result = evidence({
    reviews: reviews(
      { id: 1, user: actorResponse("author", 3) },
      { id: 2, user: actorResponse("review-bot", 50, "Bot") }
    ),
  });
  expect(result.humanReviews).toEqual([]);
});

test("a later comment does not discard an approval", () => {
  const result = evidence({
    ledger: ledger({ observedRevision: observed() }),
    reviews: reviews(
      { id: 1, submitted_at: AFTER },
      { id: 2, state: "COMMENTED", submitted_at: LATER }
    ),
  });
  expect(result.humanReviews).toEqual([approvedAt(BASE)]);
});

test("a later comment does not clear a change request", () => {
  const result = evidence({
    reviews: reviews(
      { id: 1, state: "CHANGES_REQUESTED", submitted_at: AFTER },
      { id: 2, state: "COMMENTED", submitted_at: LATER }
    ),
  });
  expect(result.humanReviews).toEqual([
    {
      reviewer: "reviewer (user 7)",
      state: "changes_requested",
      subject: null,
    },
  ]);
});

test("a dismissed approval no longer approves", () => {
  const result = evidence({
    reviews: reviews({ state: "DISMISSED", submitted_at: AFTER }),
  });
  expect(result.humanReviews).toEqual([
    { reviewer: "reviewer (user 7)", state: "dismissed", subject: null },
  ]);
});

test("the decision submitted last wins, whatever the review IDs say", () => {
  const objection = evidence({
    reviews: reviews(
      { id: 9, submitted_at: AFTER },
      { id: 1, state: "CHANGES_REQUESTED", submitted_at: LATER }
    ),
  });
  expect(at(objection.humanReviews).state).toBe("changes_requested");
  const approval = evidence({
    reviews: reviews(
      { id: 9, state: "CHANGES_REQUESTED", submitted_at: AFTER },
      { id: 1, submitted_at: LATER }
    ),
  });
  expect(at(approval.humanReviews).state).toBe("approved");
});

test.each([
  { order: [0, 1, 2] },
  { order: [2, 1, 0] },
  { order: [2, 0, 1] },
  { order: [1, 2, 0] },
])(
  "decisions submitted together resolve to the change request in any order $order",
  ({ order }) => {
    const result = evidence({
      reviews: reviews(...order.map((index) => at(TIED, index))),
    });
    expect(at(result.humanReviews).state).toBe("changes_requested");
  }
);

test("a dismissal submitted with an approval wins in either order", () => {
  for (const order of [
    [0, 1],
    [1, 0],
  ]) {
    const result = evidence({
      reviews: reviews(...order.map((index) => at(TIED, index))),
    });
    expect(at(result.humanReviews).state).toBe("dismissed");
  }
});

test("approvals of different commits at the same time stop collection", () => {
  expect(() =>
    evidence({
      reviews: reviews(
        { id: 1, submitted_at: AFTER },
        { commit_id: OTHER, id: 2, submitted_at: AFTER }
      ),
    })
  ).toThrow(HumanReviewError);
});

// The parser already refuses these, so this guards a caller that builds
// reviews some other way.
test.each([
  { submittedAt: null },
  { submittedAt: "yesterday" },
  { submittedAt: "2026-01-01T00:10:00" },
  { submittedAt: "2026-01-01T00:10:00.500Z" },
  { submittedAt: "2026-02-30T00:10:00Z" },
])("a decision without a readable UTC time stops collection %p", (broken) => {
  const parsed = reviews(
    { id: 1, submitted_at: AFTER },
    { id: 2, submitted_at: AFTER }
  );
  expect(() =>
    evidence({ reviews: [at(parsed, 0), { ...at(parsed, 1), ...broken }] })
  ).toThrow(HumanReviewError);
});

test("an approval first seen with no earlier snapshot stays unbound", () => {
  const result = evidence({ reviews: reviews({ submitted_at: AFTER }) });
  expect(result.humanReviews).toEqual([
    { reviewer: "reviewer (user 7)", state: "approved", subject: null },
  ]);
  expect(result.ledger.reviewBindings).toEqual({});
});

test("an approval after a snapshot of this revision takes that base", () => {
  const result = evidence({
    ledger: ledger({ observedRevision: observed() }),
    reviews: reviews({ submitted_at: AFTER }),
  });
  expect(result.humanReviews).toEqual([approvedAt(BASE)]);
  expect(result.ledger.reviewBindings).toEqual({
    "900": {
      baseSha: BASE,
      headSha: HEAD,
      observedAt: BEFORE,
      submittedAt: AFTER,
    },
  });
});

test.each([
  { name: "after the approval", snapshot: observed(LATER) },
  { name: "at the same instant", snapshot: observed(AFTER) },
  { name: "of another head", snapshot: observed(BEFORE, OTHER) },
  { name: "of another base", snapshot: observed(BEFORE, HEAD, OTHER) },
  { name: "with an unreadable time", snapshot: observed("recently") },
])("a snapshot $name cannot bind the approval", ({ snapshot }) => {
  const result = evidence({
    ledger: ledger({ observedRevision: snapshot }),
    reviews: reviews({ submitted_at: AFTER }),
  });
  expect(at(result.humanReviews).subject).toBeNull();
  expect(result.ledger.reviewBindings).toEqual({});
});

test("an approval of an older commit cannot bind to the current revision", () => {
  const result = evidence({
    ledger: ledger({ observedRevision: observed() }),
    reviews: reviews({ commit_id: OTHER, submitted_at: AFTER }),
  });
  expect(at(result.humanReviews).subject).toBeNull();
});

test("a recorded binding keeps its base when the base moves", () => {
  const binding = {
    baseSha: BASE,
    headSha: HEAD,
    observedAt: BEFORE,
    submittedAt: AFTER,
  };
  const result = evidence({
    ledger: ledger({
      observedRevision: observed(BEFORE, HEAD, OTHER),
      reviewBindings: { "900": binding },
    }),
    pullRequest: pullRequest({
      base: {
        ref: "main",
        repo: { full_name: REPOSITORY, id: 100 },
        sha: OTHER,
      },
    }),
    reviews: reviews({ submitted_at: AFTER }),
  });
  expect(result.humanReviews).toEqual([approvedAt(BASE)]);
  expect(result.ledger.reviewBindings).toEqual({ "900": binding });
});

test("a recorded binding that no longer matches its review binds nothing", () => {
  const result = evidence({
    ledger: ledger({
      observedRevision: observed(),
      reviewBindings: {
        "900": {
          baseSha: BASE,
          headSha: OTHER,
          observedAt: BEFORE,
          submittedAt: AFTER,
        },
      },
    }),
    reviews: reviews({ submitted_at: AFTER }),
  });
  expect(at(result.humanReviews).subject).toBeNull();
});

test("the ledger passed in is left as it was", () => {
  const before = ledger({
    observedRevision: observed(),
    requiredReviewers: [user("old-name")],
  });
  const snapshot = structuredClone(before);
  evidence({
    ledger: before,
    pullRequest: pullRequest({ requested_reviewers: [actorResponse()] }),
    reviews: reviews({ submitted_at: AFTER }),
  });
  expect(before).toEqual(snapshot);
});

test("the evaluator accepts a bound approval from the assigned reviewer", () => {
  const result = evidence({
    ledger: ledger({ observedRevision: observed() }),
    pullRequest: pullRequest({ requested_reviewers: [actorResponse()] }),
    reviews: reviews({ submitted_at: AFTER }),
  });
  expect(humanGate(result)?.conclusion).toBe("success");
});

test("the evaluator blocks an unbound approval and an approval of an old base", () => {
  const unbound = evidence({
    pullRequest: pullRequest({ requested_reviewers: [actorResponse()] }),
    reviews: reviews({ submitted_at: AFTER }),
  });
  expect(humanGate(unbound)?.conclusion).toBe("failure");
  const moved = evidence({
    ledger: ledger({
      reviewBindings: {
        "900": {
          baseSha: OTHER,
          headSha: HEAD,
          observedAt: BEFORE,
          submittedAt: AFTER,
        },
      },
    }),
    pullRequest: pullRequest({ requested_reviewers: [actorResponse()] }),
    reviews: reviews({ submitted_at: AFTER }),
  });
  expect(humanGate(moved)?.conclusion).toBe("failure");
});

test("a base change after the snapshot refuses a new binding", () => {
  const snapshot = ledger({ observedRevision: observed() });
  const moved = evidence({
    baseChanges: parseBaseChanges([
      { created_at: "2026-01-01T00:05:00Z", event: "base_ref_changed" },
    ]),
    ledger: snapshot,
    pullRequest: assigned(),
    reviews: reviews({ submitted_at: AFTER }),
  });
  expect(at(moved.humanReviews).subject).toBeNull();
  expect(moved.ledger.reviewBindings).toEqual({});
  expect(humanGate(moved)?.conclusion).toBe("failure");
});

test.each([
  {
    at: BEFORE,
    event: "base_ref_force_pushed",
    name: "at the snapshot instant",
  },
  { at: LATER, event: "base_ref_changed", name: "after the approval" },
])(
  "a base change $name also refuses the binding",
  ({ at: createdAt, event }) => {
    const result = evidence({
      baseChanges: parseBaseChanges([{ created_at: createdAt, event }]),
      ledger: ledger({ observedRevision: observed() }),
      reviews: reviews({ submitted_at: AFTER }),
    });
    expect(at(result.humanReviews).subject).toBeNull();
  }
);

test("a base change before the snapshot leaves the binding rule alone", () => {
  const result = evidence({
    baseChanges: parseBaseChanges([
      { created_at: "2025-12-31T23:00:00Z", event: "base_ref_changed" },
    ]),
    ledger: ledger({ observedRevision: observed() }),
    reviews: reviews({ submitted_at: AFTER }),
  });
  expect(result.humanReviews).toEqual([approvedAt(BASE)]);
});

test("a recorded binding does not follow the head when the head moves", () => {
  const result = evidence({
    ledger: ledger({
      reviewBindings: {
        "900": {
          baseSha: BASE,
          headSha: HEAD,
          observedAt: BEFORE,
          submittedAt: AFTER,
        },
      },
    }),
    pullRequest: pullRequest({
      head: { ref: "feature", repo: { id: 100 }, sha: OTHER },
      requested_reviewers: [actorResponse()],
    }),
    reviews: reviews({ submitted_at: AFTER }),
  });
  expect(result.humanReviews).toEqual([approvedAt(BASE)]);
  expect(humanGate(result, OTHER)?.conclusion).toBe("failure");
});

test("a recorded binding with another submission time binds nothing", () => {
  const result = evidence({
    ledger: ledger({
      reviewBindings: {
        "900": {
          baseSha: BASE,
          headSha: HEAD,
          observedAt: BEFORE,
          submittedAt: LATER,
        },
      },
    }),
    reviews: reviews({ submitted_at: AFTER }),
  });
  expect(at(result.humanReviews).subject).toBeNull();
});

test("one reviewer's approval does not hide another's change request", () => {
  const result = evidence({
    ledger: ledger({ observedRevision: observed() }),
    pullRequest: assigned(),
    reviews: reviews(
      {
        id: 1,
        state: "CHANGES_REQUESTED",
        submitted_at: AFTER,
        user: actorResponse("zed", 8),
      },
      { id: 2, submitted_at: LATER }
    ),
  });
  expect(result.humanReviews).toEqual([
    approvedAt(BASE),
    { reviewer: "zed (user 8)", state: "changes_requested", subject: null },
  ]);
  expect(humanGate(result)?.conclusion).toBe("failure");
});

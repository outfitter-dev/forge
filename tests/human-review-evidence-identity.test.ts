import { expect, test } from "bun:test";

import {
  parseBaseChanges,
  parseReviewRequests,
} from "../src/parse-github-pull-request.ts";
import { at, REPOSITORY } from "./evidence-fixtures.ts";
import {
  actorResponse,
  BASE,
  ghostResponse,
  HEAD,
  reviewRequestedEvent,
  teamResponse,
} from "./github-fixtures.ts";
import {
  AFTER,
  approvedAt,
  assigned,
  BEFORE,
  BETWEEN,
  EARLY,
  evidence,
  humanGate,
  LATER,
  ledger,
  observed,
  OTHER,
  PAST,
  pullRequest,
  READ,
  reviews,
  team,
  TIED,
  user,
} from "./human-review-evidence-fixtures.ts";

test("reviewers and requirements come out sorted whatever order they arrive in", () => {
  const result = evidence({
    ledger: ledger({ requiredReviewers: [user("zed", 8), user("amy", 6)] }),
    pullRequest: pullRequest({
      requested_reviewers: [actorResponse("mia", 9)],
    }),
    reviews: reviews(
      { id: 1, submitted_at: AFTER, user: actorResponse("zed", 8) },
      { id: 2, submitted_at: AFTER, user: actorResponse("amy", 6) }
    ),
  });
  expect(result.assignments.requiredReviewers).toEqual([
    "amy (user 6)",
    "mia (user 9)",
    "zed (user 8)",
  ]);
  expect(result.humanReviews.map((review) => review.reviewer)).toEqual([
    "amy (user 6)",
    "zed (user 8)",
  ]);
});

test("a dismissed later review does not clear an earlier change request", () => {
  const result = evidence({
    reviews: reviews(
      { id: 1, state: "CHANGES_REQUESTED", submitted_at: AFTER },
      { id: 2, state: "DISMISSED", submitted_at: LATER }
    ),
  });
  expect(result.humanReviews).toEqual([
    {
      reviewer: "reviewer (user 7)",
      state: "changes_requested",
      subject: null,
    },
  ]);
  expect(humanGate(result)?.conclusion).toBe("failure");
});

test("a dismissed later review does not bring back an earlier approval", () => {
  const result = evidence({
    ledger: ledger({ observedRevision: observed() }),
    reviews: reviews(
      { id: 1, submitted_at: AFTER },
      { id: 2, state: "DISMISSED", submitted_at: LATER }
    ),
  });
  expect(result.humanReviews).toEqual([
    { reviewer: "reviewer (user 7)", state: "dismissed", subject: null },
  ]);
});

test("each review by a deleted account stands alone and never approves", () => {
  const result = evidence({
    ledger: ledger({ observedRevision: observed() }),
    pullRequest: pullRequest({ user: ghostResponse() }),
    reviews: reviews(
      {
        id: 1,
        state: "CHANGES_REQUESTED",
        submitted_at: AFTER,
        user: ghostResponse(),
      },
      { id: 2, submitted_at: LATER, user: ghostResponse() }
    ),
  });
  expect(result.humanReviews).toEqual([
    { reviewer: "ghost#1", state: "changes_requested", subject: null },
    { reviewer: "ghost#2", state: "approved", subject: null },
  ]);
  expect(result.ledger.reviewBindings).toEqual({});
  expect(humanGate(result)?.conclusion).toBe("failure");
});

test("the result shares no objects with the ledger passed in", () => {
  const before = ledger({
    observedRevision: observed(),
    requiredReviewers: [user()],
    reviewBindings: {
      "7": {
        baseSha: BASE,
        headSha: HEAD,
        observedAt: BEFORE,
        submittedAt: AFTER,
      },
    },
  });
  const result = evidence({ ledger: before });
  expect(at(result.ledger.requiredReviewers)).not.toBe(
    at(before.requiredReviewers)
  );
  expect(result.ledger.observedRevision).not.toBe(before.observedRevision);
  expect(result.ledger.reviewBindings["7"]).not.toBe(
    before.reviewBindings["7"]
  );
  expect(result.ledger).toEqual(before);
});

test.each([
  { name: "at the instant of the read", readAt: AFTER },
  { name: "after the read", readAt: "2026-01-01T00:09:59Z" },
  { name: "when the read time is unreadable", readAt: "just now" },
])(
  "an approval submitted $name is left for the next collection",
  ({ readAt }) => {
    const result = evidence({
      ledger: ledger({ observedRevision: observed() }),
      pullRequest: assigned(),
      pullRequestReadAt: readAt,
      reviews: reviews({ submitted_at: AFTER }),
    });
    expect(at(result.humanReviews).subject).toBeNull();
    expect(result.ledger.reviewBindings).toEqual({});
    expect(humanGate(result)?.conclusion).toBe("failure");
  }
);

test.each([{ order: [0, 2] }, { order: [2, 0] }])(
  "an approval and a change request submitted together block in order $order",
  ({ order }) => {
    const result = evidence({
      ledger: ledger({ observedRevision: observed() }),
      reviews: reviews(...order.map((index) => at(TIED, index))),
    });
    expect(result.humanReviews).toEqual([
      {
        reviewer: "reviewer (user 7)",
        state: "changes_requested",
        subject: null,
      },
    ]);
    expect(humanGate(result)?.conclusion).toBe("failure");
  }
);

test("a stack change after the snapshot refuses a new binding", () => {
  const result = evidence({
    baseChanges: parseBaseChanges([
      { created_at: "2026-01-01T00:05:00Z", event: "removed_from_stack" },
    ]),
    ledger: ledger({ observedRevision: observed() }),
    reviews: reviews({ submitted_at: AFTER }),
  });
  expect(at(result.humanReviews).subject).toBeNull();
});

test("a base change with an unreadable time refuses a new binding", () => {
  const result = evidence({
    baseChanges: [{ createdAt: "some time ago", event: "base_ref_changed" }],
    ledger: ledger({ observedRevision: observed() }),
    reviews: reviews({ submitted_at: AFTER }),
  });
  expect(at(result.humanReviews).subject).toBeNull();
});

test("a requested reviewer whose account was deleted stays required and unmet", () => {
  const result = evidence({
    ledger: ledger({ observedRevision: observed() }),
    pullRequest: pullRequest({ requested_reviewers: [ghostResponse()] }),
    reviews: reviews({ submitted_at: AFTER, user: ghostResponse() }),
  });
  expect(result.assignments.requiredReviewers).toEqual(["ghost (user 10137)"]);
  expect(result.ledger.requiredReviewers).toEqual([user("ghost", 10_137)]);
  expect(result.humanReviews).toEqual([
    { reviewer: "ghost#900", state: "approved", subject: null },
  ]);
  expect(humanGate(result)?.conclusion).toBe("failure");
});

test("the first collection records the revision it read, at the time it read it", () => {
  expect(evidence().ledger.observedRevision).toEqual(observed(READ));
});

test("an unchanged revision keeps its earlier snapshot", () => {
  const result = evidence({ ledger: ledger({ observedRevision: observed() }) });
  expect(result.ledger.observedRevision).toEqual(observed(BEFORE));
});

test.each([
  {
    expected: observed(READ, OTHER),
    input: {
      pullRequest: pullRequest({
        head: { ref: "feature", repo: { id: 100 }, sha: OTHER },
      }),
    },
    name: "the head moved",
  },
  {
    expected: observed(READ, HEAD, OTHER),
    input: {
      pullRequest: pullRequest({
        base: {
          ref: "main",
          repo: { full_name: REPOSITORY, id: 100 },
          sha: OTHER,
        },
      }),
    },
    name: "the base moved",
  },
  {
    expected: observed(READ),
    input: {
      baseChanges: parseBaseChanges([
        { created_at: AFTER, event: "base_ref_force_pushed" },
      ]),
    },
    name: "the base may have changed since",
  },
  {
    expected: observed(READ),
    input: { ledger: ledger({ observedRevision: observed("long ago") }) },
    name: "its own time is unreadable",
  },
])("a snapshot is replaced when $name", ({ expected, input }) => {
  const result = evidence({
    ledger: ledger({ observedRevision: observed() }),
    ...input,
  });
  expect(result.ledger.observedRevision).toEqual(expected);
});

test("an unreadable read time records no new snapshot", () => {
  const result = evidence({ pullRequestReadAt: "just now" });
  expect(result.ledger.observedRevision).toBeNull();
});

test("an approval in the same second as a read binds at the next collection", () => {
  const approval = reviews({ submitted_at: AFTER });
  const first = evidence({
    ledger: ledger({ observedRevision: observed() }),
    pullRequest: assigned(),
    pullRequestReadAt: AFTER,
    reviews: approval,
  });
  expect(at(first.humanReviews).subject).toBeNull();
  const second = evidence({
    ledger: first.ledger,
    pullRequest: assigned(),
    pullRequestReadAt: LATER,
    reviews: approval,
  });
  expect(second.humanReviews).toEqual([approvedAt(BASE)]);
  expect(humanGate(second)?.conclusion).toBe("success");
});

test("an approval one collection did not see binds at the next", () => {
  const first = evidence({
    ledger: ledger({ observedRevision: observed() }),
    pullRequest: assigned(),
    pullRequestReadAt: LATER,
  });
  const second = evidence({
    ledger: first.ledger,
    pullRequest: assigned(),
    reviews: reviews({ submitted_at: AFTER }),
  });
  expect(second.humanReviews).toEqual([approvedAt(BASE)]);
  expect(humanGate(second)?.conclusion).toBe("success");
});

test("an approval in the same second as the read that first records a revision never binds", () => {
  const approval = reviews({ submitted_at: AFTER });
  const first = evidence({
    pullRequest: assigned(),
    pullRequestReadAt: AFTER,
    reviews: approval,
  });
  expect(first.ledger.observedRevision).toEqual(observed(AFTER));
  const second = evidence({
    ledger: first.ledger,
    pullRequest: assigned(),
    pullRequestReadAt: LATER,
    reviews: approval,
  });
  expect(at(second.humanReviews).subject).toBeNull();
  expect(second.ledger.reviewBindings).toEqual({});
  expect(humanGate(second)?.conclusion).toBe("failure");
});

test("a snapshot later than the read is kept, and nothing binds at that collection", () => {
  const result = evidence({
    ledger: ledger({ observedRevision: observed(LATER) }),
    pullRequest: assigned(),
    pullRequestReadAt: AFTER,
    reviews: reviews({ submitted_at: EARLY }),
  });
  expect(result.ledger.observedRevision).toEqual(observed(LATER));
  expect(at(result.humanReviews).subject).toBeNull();
  expect(result.ledger.reviewBindings).toEqual({});
  expect(humanGate(result)?.conclusion).toBe("failure");
});

test("once a read passes a kept snapshot's time, only an approval after that time binds", () => {
  const first = evidence({
    ledger: ledger({ observedRevision: observed(LATER) }),
    pullRequest: assigned(),
    pullRequestReadAt: AFTER,
  });
  const tooEarly = evidence({
    ledger: first.ledger,
    pullRequest: assigned(),
    reviews: reviews({ submitted_at: BETWEEN }),
  });
  expect(at(tooEarly.humanReviews).subject).toBeNull();
  expect(humanGate(tooEarly)?.conclusion).toBe("failure");
  const second = evidence({
    ledger: first.ledger,
    pullRequest: assigned(),
    reviews: reviews({ submitted_at: PAST }),
  });
  expect(second.ledger.observedRevision).toEqual(observed(LATER));
  expect(second.humanReviews).toEqual([approvedAt(BASE)]);
  expect(humanGate(second)?.conclusion).toBe("success");
});

const reasonCodes = (result: ReturnType<typeof evidence>) =>
  humanGate(result)?.reasons.map((item) => item.code);

test("a required reviewer who changed login is one requirement their approval meets", () => {
  const result = evidence({
    ledger: ledger({
      observedRevision: observed(),
      requiredReviewers: [user("old-name")],
    }),
    reviews: reviews({ submitted_at: AFTER, user: actorResponse("new-name") }),
  });
  expect(result.assignments.requiredReviewers).toEqual(["new-name (user 7)"]);
  expect(result.ledger.requiredReviewers).toEqual([user("new-name")]);
  expect(result.humanReviews).toEqual([approvedAt(BASE, "new-name (user 7)")]);
  expect(humanGate(result)?.conclusion).toBe("success");
});

test("a ledger entry takes the login GitHub shows now", () => {
  const result = evidence({
    ledger: ledger({ requiredReviewers: [user("old-name")] }),
    requests: parseReviewRequests([
      reviewRequestedEvent({ requested_reviewer: actorResponse("new-name") }),
    ]),
  });
  expect(result.assignments.requiredReviewers).toEqual(["new-name (user 7)"]);
  expect(result.ledger.requiredReviewers).toEqual([user("new-name")]);
});

test("another account holding a required reviewer's old login does not meet the requirement", () => {
  const result = evidence({
    ledger: ledger({
      observedRevision: observed(),
      requiredReviewers: [user()],
    }),
    reviews: reviews({
      submitted_at: AFTER,
      user: actorResponse("reviewer", 99),
    }),
  });
  expect(result.assignments.requiredReviewers).toEqual(["reviewer (user 7)"]);
  expect(result.ledger.requiredReviewers).toEqual([user()]);
  expect(result.humanReviews).toEqual([approvedAt(BASE, "reviewer (user 99)")]);
  expect(humanGate(result)?.conclusion).toBe("failure");
  expect(reasonCodes(result)).toEqual(["approval-required"]);
});

test("a change request from the account holding an old login is its own reviewer", () => {
  const result = evidence({
    ledger: ledger({
      observedRevision: observed(),
      requiredReviewers: [user()],
    }),
    reviews: reviews(
      { id: 1, submitted_at: AFTER, user: actorResponse("renamed") },
      {
        id: 2,
        state: "CHANGES_REQUESTED",
        submitted_at: LATER,
        user: actorResponse("reviewer", 99),
      }
    ),
  });
  expect(result.assignments.requiredReviewers).toEqual(["renamed (user 7)"]);
  expect(result.humanReviews).toEqual([
    approvedAt(BASE, "renamed (user 7)"),
    {
      reviewer: "reviewer (user 99)",
      state: "changes_requested",
      subject: null,
    },
  ]);
  expect(reasonCodes(result)).toEqual(["changes-requested"]);
});

test("two accounts with one login in the same response are two reviewers", () => {
  const result = evidence({
    ledger: ledger({ observedRevision: observed() }),
    pullRequest: pullRequest({
      requested_reviewers: [actorResponse("twin", 22)],
    }),
    reviews: reviews(
      {
        id: 1,
        state: "CHANGES_REQUESTED",
        submitted_at: AFTER,
        user: actorResponse("twin", 21),
      },
      { id: 2, submitted_at: LATER, user: actorResponse("twin", 22) }
    ),
  });
  expect(result.humanReviews).toEqual([
    { reviewer: "twin (user 21)", state: "changes_requested", subject: null },
    approvedAt(BASE, "twin (user 22)"),
  ]);
  expect(reasonCodes(result)).toEqual(["changes-requested"]);
});

test("a team that changed slug is one requirement", () => {
  const result = evidence({
    ledger: ledger({ requiredReviewers: [team()] }),
    pullRequest: pullRequest({ requested_teams: [teamResponse("platform")] }),
  });
  expect(result.assignments.requiredReviewers).toEqual(["platform (team 31)"]);
  expect(result.ledger.requiredReviewers).toEqual([team("platform")]);
});

// A name is free text here: the label must keep kinds apart whatever it holds.
test.each([
  { login: "reviewer" },
  { login: "core" },
  { login: "team:core" },
  { login: "core (team 7)" },
  { login: "(team 7)" },
])(
  "a person named $login does not meet a team requirement that has the same number",
  ({ login }) => {
    const result = evidence({
      ledger: ledger({ observedRevision: observed() }),
      pullRequest: pullRequest({ requested_teams: [teamResponse("core", 7)] }),
      reviews: reviews({ submitted_at: AFTER, user: actorResponse(login) }),
    });
    expect(result.assignments.requiredReviewers).toEqual(["core (team 7)"]);
    expect(result.humanReviews).toEqual([
      approvedAt(BASE, `${login} (user 7)`),
    ]);
    expect(humanGate(result)?.conclusion).toBe("failure");
    expect(reasonCodes(result)).toEqual(["approval-required"]);
  }
);

test("a team named like a person's label does not stand in for that person", () => {
  const result = evidence({
    ledger: ledger({
      observedRevision: observed(),
      requiredReviewers: [user()],
    }),
    pullRequest: pullRequest({
      requested_teams: [teamResponse("reviewer (user 7)", 7)],
    }),
  });
  expect(result.assignments.requiredReviewers).toEqual([
    "reviewer (user 7)",
    "reviewer (user 7) (team 7)",
  ]);
  expect(reasonCodes(result)).toEqual([
    "approval-required",
    "approval-required",
  ]);
});

const collectInOrder = (reversed: boolean) => {
  const inOrder = <T>(items: T[]): T[] =>
    reversed ? items.toReversed() : items;
  return evidence({
    ledger: ledger({
      requiredReviewers: inOrder([
        user("zed", 8),
        team("security", 32),
        user("amy", 6),
        team(),
      ]),
    }),
    pullRequest: pullRequest({
      requested_reviewers: inOrder([
        actorResponse("mia", 9),
        actorResponse("bob", 4),
      ]),
    }),
    requests: parseReviewRequests(
      inOrder([
        reviewRequestedEvent({ requested_reviewer: actorResponse("zed", 8) }),
        reviewRequestedEvent({
          requested_reviewer: undefined,
          requested_team: teamResponse("docs", 30),
        }),
      ])
    ),
  });
};

test("the requirements do not depend on the order anything arrives in", () => {
  const forward = collectInOrder(false);
  expect(collectInOrder(true)).toEqual(forward);
  expect(forward.ledger.requiredReviewers).toEqual([
    team("docs", 30),
    team(),
    team("security", 32),
    user("bob", 4),
    user("amy", 6),
    user("zed", 8),
    user("mia", 9),
  ]);
  expect(forward.assignments.requiredReviewers).toEqual([
    "amy (user 6)",
    "bob (user 4)",
    "docs (team 30)",
    "maintainers (team 31)",
    "mia (user 9)",
    "security (team 32)",
    "zed (user 8)",
  ]);
});

test("an account named two ways in one collection gets one name in either order", () => {
  const events = [
    reviewRequestedEvent({ requested_reviewer: actorResponse("new-name") }),
    reviewRequestedEvent({ requested_reviewer: actorResponse("old-name") }),
  ];
  const forward = evidence({ requests: parseReviewRequests(events) });
  const backward = evidence({
    requests: parseReviewRequests(events.toReversed()),
  });
  expect(forward.ledger.requiredReviewers).toEqual([user("new-name")]);
  expect(backward).toEqual(forward);
});

test("one account reviewing under two logins is one reviewer, so a dismissal still counts", () => {
  const result = evidence({
    ledger: ledger({ observedRevision: observed() }),
    pullRequest: pullRequest({ requested_reviewers: [actorResponse("aaa")] }),
    reviews: reviews(
      { id: 1, submitted_at: AFTER, user: actorResponse("aaa") },
      {
        id: 2,
        state: "DISMISSED",
        submitted_at: LATER,
        user: actorResponse("zzz"),
      }
    ),
  });
  expect(result.humanReviews).toEqual([
    { reviewer: "aaa (user 7)", state: "dismissed", subject: null },
  ]);
  expect(humanGate(result)?.conclusion).toBe("failure");
});

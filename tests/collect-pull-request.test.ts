import { expect, test } from "bun:test";

import { collectPullRequest } from "../src/index.ts";
import type { PullRequestCollectionResult } from "../src/index.ts";
import {
  APPROVED,
  approvedPass,
  baseAt,
  BEFORE,
  collect,
  collected,
  evaluate,
  FIRST_PASS,
  HOLD,
  OTHER,
  pages,
  pass,
  pr,
  request,
  REVIEWER,
  scripted,
  SECOND_PASS,
  snapshot,
} from "./collect-pull-request-fixtures.ts";
import type { Pass } from "./collect-pull-request-fixtures.ts";
import { at, provenance, subject } from "./evidence-fixtures.ts";
import {
  actorResponse,
  BASE,
  HEAD,
  reviewRequestedEvent,
  reviewResponse,
  teamResponse,
} from "./github-fixtures.ts";

test("a stable collection is evidence the evaluator accepts", async () => {
  const result = collected(
    await collect(approvedPass(), undefined, { ledger: snapshot() })
  );
  expect(result.evidence).toStrictEqual({
    assignments: { recorded: true, requiredReviewers: [REVIEWER] },
    draft: false,
    humanReviews: [
      { reviewer: REVIEWER, state: "approved", subject: subject(12) },
    ],
    mergeAuthorized: true,
    mergeable: true,
    open: true,
    provenance: provenance("collector"),
    subject: subject(12),
    unresolvedThreads: 0,
  });
  expect(result.ledger).toEqual({
    observedRevision: { baseSha: BASE, headSha: HEAD, observedAt: BEFORE },
    requiredReviewers: [{ id: 7, kind: "user", login: "reviewer" }],
    reviewBindings: {
      "900": {
        baseSha: BASE,
        headSha: HEAD,
        observedAt: BEFORE,
        submittedAt: APPROVED,
      },
    },
    reviewFindings: { findings: [], recorded: false },
  });
  const evaluated = evaluate(result.evidence);
  expect(evaluated.gate("human-review").conclusion).toBe("success");
  expect(evaluated.gate("mergeability").conclusion).toBe("success");
  expect(evaluated.eligible).toBe(true);
});

test("the first pass reads reviews, then the pull request, then the timeline, then threads, and the second pass reads all four again", async () => {
  const fixture = scripted(pass());
  await collectPullRequest(request(), fixture.reads);
  expect(fixture.calls).toEqual([...FIRST_PASS, ...SECOND_PASS]);
});

test("only an approval submitted before the first pull request read is bound", async () => {
  const approval = {
    reviews: [reviewResponse({ submitted_at: "2026-01-01T00:40:00Z" })],
    timeline: [reviewRequestedEvent()],
  };
  const result = collected(
    await collect(
      pass({ ...approval, servedAt: "2026-01-01T00:30:00Z" }),
      pass({ ...approval, servedAt: "2026-01-01T00:50:00Z" }),
      { ledger: snapshot() }
    )
  );
  expect(at(result.evidence.humanReviews).subject).toBeNull();
  expect(result.ledger.reviewBindings).toEqual({});
  expect(evaluate(result.evidence).gate("human-review").conclusion).toBe(
    "failure"
  );
});

test("a head that moves between the passes stops the collection and returns no ledger", async () => {
  const moved = pr({ head: { ref: "feature", repo: { id: 100 }, sha: OTHER } });
  const result = await collect(
    approvedPass(),
    approvedPass({ pullRequest: moved }),
    { ledger: snapshot() }
  );
  expect(result).toStrictEqual({
    reason: "pull-request-changed",
    status: "changed",
  });
  expect(result).not.toHaveProperty("ledger");
});

type ChangedReason = Extract<
  PullRequestCollectionResult,
  { status: "changed" }
>["reason"];

test.each<{ name: string; reason: ChangedReason; first?: Pass; second: Pass }>([
  {
    name: "the base commit moves",
    reason: "pull-request-changed",
    second: pass({ pullRequest: pr({ base: baseAt(OTHER) }) }),
  },
  {
    name: "the base branch is another one",
    reason: "pull-request-changed",
    second: pass({
      pullRequest: pr({ base: { ...baseAt(BASE), ref: "release" } }),
    }),
  },
  {
    name: "it becomes a draft",
    reason: "pull-request-changed",
    second: pass({ pullRequest: pr({ draft: true }) }),
  },
  {
    name: "it is closed",
    reason: "pull-request-changed",
    second: pass({ pullRequest: pr({ state: "closed" }) }),
  },
  {
    name: "a label is added",
    reason: "pull-request-changed",
    second: pass({
      pullRequest: pr({
        labels: [
          { id: 5, name: "docs" },
          { id: 6, name: "bug" },
        ],
      }),
    }),
  },
  {
    name: "the hold label appears",
    reason: "pull-request-changed",
    second: pass({ pullRequest: pr({ labels: [{ id: 9, name: HOLD }] }) }),
  },
  {
    first: pass({ pullRequest: pr({ mergeable: null }) }),
    name: "GitHub computes mergeable",
    reason: "pull-request-changed",
    second: pass({ pullRequest: pr({ mergeable: true }) }),
  },
  {
    name: "a reviewer is requested on the pull request",
    reason: "pull-request-changed",
    second: pass({
      pullRequest: pr({ requested_reviewers: [actorResponse()] }),
    }),
  },
  {
    name: "a team is requested on the pull request",
    reason: "pull-request-changed",
    second: pass({ pullRequest: pr({ requested_teams: [teamResponse()] }) }),
  },
  {
    name: "a review arrives",
    reason: "reviews-changed",
    second: pass({ reviews: [reviewResponse()] }),
  },
  {
    name: "a review request is recorded",
    reason: "timeline-changed",
    second: pass({ timeline: [reviewRequestedEvent()] }),
  },
  {
    name: "a base change is recorded",
    reason: "timeline-changed",
    second: pass({
      timeline: [{ created_at: APPROVED, event: "base_ref_changed" }],
    }),
  },
  {
    name: "a review thread is opened",
    reason: "threads-changed",
    second: pass({ threads: pages([false]) }),
  },
])(
  "the collection is refused as changed when $name between the passes",
  async ({ first, reason, second }) => {
    const result = await collect(first ?? pass(), second);
    expect(result).toStrictEqual({ reason, status: "changed" });
  }
);

test("a difference no decision reads does not refuse the collection", async () => {
  const result = await collect(
    pass(),
    pass({
      pullRequest: pr({ title: "Retitled between the passes" }),
      servedAt: "2026-01-01T01:00:09Z",
      timeline: [{ event: "commented", id: 77 }],
    })
  );
  expect(result.status).toBe("collected");
});

test("mergeable that GitHub has not computed stays unknown and blocks landing", async () => {
  const result = collected(
    await collect(pass({ pullRequest: pr({ mergeable: null }) }))
  );
  expect(result.evidence.mergeable).toBeNull();
  expect(evaluate(result.evidence).gate("mergeability")).toEqual({
    conclusion: "failure",
    paths: ["facts.pullRequest.mergeable"],
  });
});

test.each([
  { fact: "open", observed: { state: "closed" }, value: false },
  { fact: "draft", observed: { draft: true }, value: true },
  { fact: "mergeable", observed: { mergeable: false }, value: false },
] as const)(
  "a pull request observed with $observed is collected with $fact $value and blocks landing",
  async ({ fact, observed, value }) => {
    const result = collected(
      await collect(pass({ pullRequest: pr(observed) }))
    );
    expect(result.evidence[fact]).toBe(value);
    expect(evaluate(result.evidence).gate("mergeability")).toEqual({
      conclusion: "failure",
      paths: [`facts.pullRequest.${fact}`],
    });
  }
);

test.each([{ name: HOLD }, { name: "Forge:Hold" }])(
  "a pull request labeled $name is not authorized to land",
  async ({ name }) => {
    const held = pr({
      labels: [
        { id: 5, name: "docs" },
        { id: 9, name },
      ],
    });
    const result = collected(await collect(pass({ pullRequest: held })));
    expect(result.evidence.mergeAuthorized).toBe(false);
    expect(evaluate(result.evidence).gate("mergeability")).toEqual({
      conclusion: "failure",
      paths: ["facts.pullRequest.mergeAuthorized"],
    });
  }
);

test("a pull request from the base repository without the hold label may land", async () => {
  const result = collected(
    await collect(pass({ pullRequest: pr({ labels: [] }) }))
  );
  expect(result.evidence.mergeAuthorized).toBe(true);
});

/** Whether a base-repository pull request carrying these labels may land under this hold label. */
const mayLand = async (labels: readonly string[], holdLabel: string) => {
  const labeled = pr({
    labels: labels.map((name, index) => ({ id: index + 1, name })),
  });
  const result = collected(
    await collect(pass({ pullRequest: labeled }), undefined, { holdLabel })
  );
  return result.evidence.mergeAuthorized;
};

const OTHER_HOLD = "do not land";
/** The Kelvin sign, which a Unicode lower-casing turns into the letter k. */
const KELVIN = "K";
/** The long s, which looks like an f. */
const LONG_S = "ſ";

test.each([
  { hold: HOLD, labels: [HOLD, "docs"] },
  { hold: HOLD, labels: ["docs", "FORGE:HOLD", "bug"] },
  { hold: OTHER_HOLD, labels: [OTHER_HOLD] },
  { hold: OTHER_HOLD, labels: ["Do Not Land", "docs"] },
  // Capitals on the request side: both names are folded, not only GitHub's.
  { hold: "Forge:Hold", labels: [HOLD] },
  { hold: "DO NOT LAND", labels: ["docs", OTHER_HOLD] },
])(
  "labels $labels hold a pull request under the hold label $hold",
  async ({ hold, labels }) => {
    expect(await mayLand(labels, hold)).toBe(false);
  }
);

test.each([
  { hold: OTHER_HOLD, labels: [HOLD] },
  { hold: HOLD, labels: [OTHER_HOLD] },
  { hold: HOLD, labels: ["not-forge:hold"] },
  { hold: HOLD, labels: ["forge:hold-later"] },
  { hold: HOLD, labels: ["hold"] },
  { hold: HOLD, labels: [`${LONG_S}orge:hold`] },
  { hold: "blocked", labels: [`bloc${KELVIN}ed`] },
])(
  "labels $labels do not hold a pull request under the hold label $hold",
  async ({ hold, labels }) => {
    expect(await mayLand(labels, hold)).toBe(true);
  }
);

test.each([
  { from: "a fork", labels: [], repo: { id: 200 } },
  { from: "a fork", labels: [{ id: 9, name: HOLD }], repo: { id: 200 } },
  { from: "a deleted fork", labels: [], repo: null },
  { from: "a deleted fork", labels: [{ id: 9, name: HOLD }], repo: null },
])(
  "a pull request from $from with labels $labels is not authorized to land",
  async ({ labels, repo }) => {
    const outside = pr({ head: { ref: "feature", repo, sha: HEAD }, labels });
    const result = collected(await collect(pass({ pullRequest: outside })));
    expect(result.evidence.mergeAuthorized).toBe(false);
    expect(evaluate(result.evidence).gate("mergeability")).toEqual({
      conclusion: "failure",
      paths: ["facts.pullRequest.mergeAuthorized"],
    });
  }
);

const THREE_PAGES = pages([false, true], [false], [true, false]);

test("unresolved threads are counted across every page", async () => {
  const fixture = scripted(pass({ threads: THREE_PAGES }));
  const result = collected(
    await collectPullRequest(request({ maxThreadPages: 3 }), fixture.reads)
  );
  expect(result.evidence.unresolvedThreads).toBe(3);
  expect(fixture.calls.filter((call) => call.startsWith("threads"))).toEqual([
    "threads:null",
    "threads:cursor-1",
    "threads:cursor-2",
    "threads:null",
    "threads:cursor-1",
    "threads:cursor-2",
  ]);
  expect(evaluate(result.evidence).gate("mergeability")).toEqual({
    conclusion: "failure",
    paths: ["facts.pullRequest.unresolvedThreads"],
  });
});

test("a thread list that does not end within the page bound is unavailable", async () => {
  const fixture = scripted(pass({ threads: THREE_PAGES }));
  const result = await collectPullRequest(
    request({ maxThreadPages: 2 }),
    fixture.reads
  );
  expect(result).toStrictEqual({
    reason: "thread-pages-exceeded",
    status: "unavailable",
  });
  expect(fixture.calls.filter((call) => call.startsWith("threads"))).toEqual([
    "threads:null",
    "threads:cursor-1",
  ]);
});

test.each([
  { served: "example/other" },
  { served: "other/project" },
  { served: "example/project-2" },
  { served: "example/proj" },
])(
  "a response for $served is a mismatch with the requested repository",
  async ({ served }) => {
    const result = await collect(
      pass({ pullRequest: pr({ base: baseAt(BASE, served) }) })
    );
    expect(result).toStrictEqual({
      reason: "repository-mismatch",
      status: "mismatch",
    });
  }
);

test.each([
  { how: "a Unicode lower-casing", served: `example/${KELVIN}it` },
  { how: "a Unicode upper-casing", served: "example/k\u0131t" },
  { how: "dropping a zero-width space", served: "example/k\u200Bit" },
])(
  "a repository name that matches only by $how is a mismatch",
  async ({ served }) => {
    const result = await collect(
      pass({ pullRequest: pr({ base: baseAt(BASE, served) }) }),
      undefined,
      { repository: "example/kit" }
    );
    expect(result).toStrictEqual({
      reason: "repository-mismatch",
      status: "mismatch",
    });
  }
);

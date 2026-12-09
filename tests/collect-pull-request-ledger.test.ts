import { expect, test } from "bun:test";

import { collectPullRequest } from "../src/index.ts";
import type {
  PullRequestCollectionRequest,
  PullRequestCollectionResult,
} from "../src/index.ts";
import {
  approvedPass,
  baseAt,
  collect,
  collected,
  EARLY,
  evaluate,
  HOLD,
  OTHER,
  pages,
  pass,
  pr,
  READ,
  request,
  REVIEWER,
  scripted,
  SECRET,
  snapshot,
} from "./collect-pull-request-fixtures.ts";
import type { Pass } from "./collect-pull-request-fixtures.ts";
import { provenance, subject } from "./evidence-fixtures.ts";
import {
  BASE,
  HEAD,
  reviewRequestedEvent,
  reviewResponse,
  threadResponse,
} from "./github-fixtures.ts";

test("a requested repository name with capitals matches GitHub's lower-case name", async () => {
  const result = collected(
    await collect(pass(), undefined, { repository: "Example/Project" })
  );
  expect(result.evidence.subject.repository).toBe("Example/Project");
});

test("a repository name that differs only in case is the requested repository", async () => {
  const result = collected(
    await collect(
      pass({ pullRequest: pr({ base: baseAt(BASE, "Example/Project") }) })
    )
  );
  expect(result.evidence.subject).toEqual(subject(12));
});

test("a response for another pull request is a mismatch", async () => {
  const result = await collect(pass({ pullRequest: pr({ number: 13 }) }));
  expect(result).toStrictEqual({
    reason: "pull-request-mismatch",
    status: "mismatch",
  });
});

const UNREADABLE: { broken: Partial<Pass>; name: string; path: string }[] = [
  {
    broken: {
      pullRequest: pr({
        head: { ref: "feature", repo: { id: 100 }, sha: SECRET },
      }),
    },
    name: "pull request",
    path: "pullRequest.head.sha",
  },
  {
    broken: { reviews: [reviewResponse({ state: SECRET })] },
    name: "reviews",
    path: "reviews[0].state",
  },
  {
    broken: { timeline: [{ created_at: SECRET, event: "base_ref_changed" }] },
    name: "timeline",
    path: "timeline[0].created_at",
  },
  {
    broken: { threads: pages([SECRET]) },
    name: "review thread",
    path: "threads.data.repository.pullRequest.reviewThreads.nodes[0].isResolved",
  },
];

test.each(UNREADABLE)(
  "an unreadable $name response stops the collection with its path and none of its content",
  async ({ broken, path }) => {
    const result = await collect(pass(broken));
    expect(result).toStrictEqual({
      path,
      reason: "response-unreadable",
      status: "unreadable",
    });
    expect(JSON.stringify(result)).not.toContain(SECRET);
  }
);

test.each(UNREADABLE)(
  "an unreadable $name response in the second pass stops the collection too",
  async ({ broken, path }) => {
    const result = await collect(pass(), pass(broken));
    expect(result).toStrictEqual({
      path,
      reason: "response-unreadable",
      status: "unreadable",
    });
  }
);

test.each(["pullRequest", "reviews", "timeline", "reviewThreads"] as const)(
  "a %s read that rejects is unavailable and nothing it threw is reported",
  async (read) => {
    const { reads } = scripted(pass());
    const result = await collectPullRequest(request(), {
      ...reads,
      [read]: () => Promise.reject(new Error(SECRET)),
    });
    expect(result).toStrictEqual({
      reason: "read-failed",
      status: "unavailable",
    });
    expect(JSON.stringify(result)).not.toContain(SECRET);
  }
);

test("a read that throws before it returns a promise is unavailable", async () => {
  const { reads } = scripted(pass());
  const result = await collectPullRequest(request(), {
    ...reads,
    reviews: () => {
      throw new Error(SECRET);
    },
  });
  expect(result).toStrictEqual({
    reason: "read-failed",
    status: "unavailable",
  });
});

test.each([
  { inPass: 1, name: "undefined", resolved: undefined },
  { inPass: 1, name: "null", resolved: null },
  { inPass: 2, name: "undefined", resolved: undefined },
  { inPass: 2, name: "null", resolved: null },
])(
  "a pull request read that resolves $name in pass $inPass is unavailable",
  async ({ inPass, resolved }) => {
    const { reads } = scripted(pass());
    const answer = reads.pullRequest;
    let made = 0;
    // The interface forbids this answer, so the read is replaced behind its type.
    Reflect.set(reads, "pullRequest", () => {
      made += 1;
      return made === inPass ? Promise.resolve(resolved) : answer();
    });
    const result = await collectPullRequest(request(), reads);
    expect(result).toStrictEqual({
      reason: "read-failed",
      status: "unavailable",
    });
  }
);

test("a servedAt that is not text is unreadable even when it prints as a valid time", async () => {
  const { reads } = scripted(pass());
  // The interface forbids this answer, so the read is replaced behind its type.
  Reflect.set(reads, "pullRequest", () =>
    Promise.resolve({ body: pr(), servedAt: { toString: () => READ } })
  );
  const result = await collectPullRequest(request(), reads);
  expect(result).toStrictEqual({
    path: "servedAt",
    reason: "served-at-unreadable",
    status: "unreadable",
  });
});

test("a read that rejects only in the second pass is unavailable", async () => {
  const { reads } = scripted(pass());
  let made = 0;
  const result = await collectPullRequest(request(), {
    ...reads,
    timeline: () => {
      made += 1;
      return made === 1
        ? Promise.resolve([])
        : Promise.reject(new Error(SECRET));
    },
  });
  expect(result).toStrictEqual({
    reason: "read-failed",
    status: "unavailable",
  });
});

test("a review history that cannot be decided is ambiguous", async () => {
  const result = await collect(
    pass({
      reviews: [
        reviewResponse({ id: 1 }),
        reviewResponse({ commit_id: OTHER, id: 2 }),
      ],
    })
  );
  expect(result).toStrictEqual({
    reason: "review-history-ambiguous",
    status: "ambiguous",
  });
});

test.each([
  { servedAt: "Thu, 01 Jan 2026 01:00:00 GMT" },
  { servedAt: "2026-01-01T01:00:00.000Z" },
  { servedAt: "2026-02-30T01:00:00Z" },
  { servedAt: "" },
])(
  "a pull request served at $servedAt is unreadable in either pass",
  async ({ servedAt }) => {
    const unreadable: PullRequestCollectionResult = {
      path: "servedAt",
      reason: "served-at-unreadable",
      status: "unreadable",
    };
    expect(await collect(pass({ servedAt }))).toStrictEqual(unreadable);
    expect(await collect(pass(), pass({ servedAt }))).toStrictEqual(unreadable);
  }
);

test("a second pull request read served earlier than the first is a stale response", async () => {
  const result = await collect(
    approvedPass(),
    approvedPass({ servedAt: "2026-01-01T00:59:59Z" }),
    { ledger: snapshot() }
  );
  expect(result).toStrictEqual({
    path: "servedAt",
    reason: "served-at-regressed",
    status: "unreadable",
  });
});

test("a second pull request read served in the same second as the first is accepted", async () => {
  const result = await collect(pass(), pass({ servedAt: READ }));
  expect(result.status).toBe("collected");
});

test("a review request the pull request no longer lists stays required while the timeline shows it", async () => {
  const result = collected(
    await collect(pass({ timeline: [reviewRequestedEvent()] }))
  );
  expect(result.evidence.assignments).toEqual({
    recorded: true,
    requiredReviewers: [REVIEWER],
  });
  expect(result.ledger.requiredReviewers).toEqual([
    { id: 7, kind: "user", login: "reviewer" },
  ]);
  expect(evaluate(result.evidence).gate("human-review").conclusion).toBe(
    "failure"
  );
});

test("an approval first seen with no earlier snapshot is unbound", async () => {
  const result = collected(await collect(approvedPass()));
  expect(result.evidence.humanReviews).toEqual([
    { reviewer: REVIEWER, state: "approved", subject: null },
  ]);
  expect(result.ledger.reviewBindings).toEqual({});
  expect(evaluate(result.evidence).gate("human-review").conclusion).toBe(
    "failure"
  );
});

test("a base change after the snapshot and before an approval leaves the approval unbound", async () => {
  const rebased = approvedPass({
    timeline: [
      reviewRequestedEvent(),
      { created_at: EARLY, event: "base_ref_changed" },
    ],
  });
  const result = collected(
    await collect(rebased, undefined, { ledger: snapshot() })
  );
  expect(result.evidence.humanReviews).toEqual([
    { reviewer: REVIEWER, state: "approved", subject: null },
  ]);
  expect(result.ledger.reviewBindings).toEqual({});
  expect(evaluate(result.evidence).gate("human-review").conclusion).toBe(
    "failure"
  );
});

test("a second collection binds an approval submitted after the first one's snapshot", async () => {
  const first = collected(
    await collect(pass({ servedAt: EARLY, timeline: [reviewRequestedEvent()] }))
  );
  expect(first.ledger.observedRevision).toEqual({
    baseSha: BASE,
    headSha: HEAD,
    observedAt: EARLY,
  });
  const second = collected(
    await collect(approvedPass(), undefined, { ledger: first.ledger })
  );
  expect(second.evidence.humanReviews).toEqual([
    { reviewer: REVIEWER, state: "approved", subject: subject(12) },
  ]);
  expect(evaluate(second.evidence).gate("human-review").conclusion).toBe(
    "success"
  );
});

test("the request's ledger is left as it was", async () => {
  const before = snapshot();
  const copy = structuredClone(before);
  const result = collected(
    await collect(approvedPass(), undefined, { ledger: before })
  );
  expect(before).toEqual(copy);
  expect(result.ledger).not.toBe(before);
  expect(Object.keys(result.ledger.reviewBindings)).toEqual(["900"]);
});

test("a request changed while the reads are awaited does not change what is collected", async () => {
  const changing = request({ ledger: snapshot() });
  const { reads } = scripted(approvedPass());
  const result = collected(
    await collectPullRequest(changing, {
      ...reads,
      timeline: () => {
        changing.ledger.observedRevision = null;
        changing.repository = "example/other";
        return reads.timeline();
      },
    })
  );
  expect(result.evidence.humanReviews).toEqual([
    { reviewer: REVIEWER, state: "approved", subject: subject(12) },
  ]);
});

test.each([{ holdLabel: 5 }, { holdLabel: [HOLD] }])(
  "a request whose hold label is not text, $holdLabel, is refused before anything is read",
  async ({ holdLabel }) => {
    const broken = request();
    // The type forbids this value, so it is set behind the type.
    Reflect.set(broken, "holdLabel", holdLabel);
    const fixture = scripted(pass());
    const result = await collectPullRequest(broken, fixture.reads);
    expect(result).toStrictEqual({
      reason: "request-malformed",
      status: "invalid-request",
    });
    expect(fixture.calls).toEqual([]);
  }
);

test.each<Partial<PullRequestCollectionRequest>>([
  { repository: "project" },
  { repository: "example/project/extra" },
  { repository: "" },
  { pullRequest: 0 },
  { pullRequest: 1.5 },
  { holdLabel: "" },
  { holdLabel: " forge:hold" },
  { holdLabel: "forge:hold " },
  { holdLabel: " " },
  { holdLabel: "forge\thold" },
  { holdLabel: "forge:hold\u007F" },
  { holdLabel: "straße" },
  { holdLabel: "café" },
  { provenance: { ...provenance("collector"), runtimeFingerprint: "1" } },
  { provenance: { ...provenance("collector"), runId: "" } },
  { maxThreadPages: 0 },
  { maxThreadPages: 1.5 },
  { maxThreadPages: Number.POSITIVE_INFINITY },
])("a request with %p is refused before anything is read", async (broken) => {
  const fixture = scripted(pass());
  const result = await collectPullRequest(request(broken), fixture.reads);
  expect(result).toStrictEqual({
    reason: "request-malformed",
    status: "invalid-request",
  });
  expect(fixture.calls).toEqual([]);
});

/** Preserve the ordinary connection envelope while varying thread observations. */
const observedPage = (
  nodes: readonly unknown[],
  pageInfo?: Record<string, unknown>
) => ({
  data: {
    repository: {
      pullRequest: {
        reviewThreads: {
          nodes,
          pageInfo: pageInfo ?? { endCursor: null, hasNextPage: false },
        },
      },
    },
  },
});

test.each([
  {
    name: "same-count thread substitution",
    second: [threadResponse({ id: "other" })],
  },
  {
    name: "author substitution",
    second: [
      threadResponse({
        comments: {
          nodes: [
            { author: { __typename: "Bot", databaseId: 99, login: "bot" } },
          ],
        },
      }),
    ],
  },
  {
    name: "same-count resolution swap",
    second: [
      threadResponse({ isResolved: true }),
      threadResponse({ id: "other", isResolved: false }),
    ],
  },
])("full thread stability rejects $name", async ({ name, second }) => {
  const first =
    name === "same-count resolution swap"
      ? [threadResponse(), threadResponse({ id: "other", isResolved: true })]
      : [threadResponse()];
  expect(
    await collect(
      pass({ threads: [observedPage(first)] }),
      pass({ threads: [observedPage(second)] })
    )
  ).toEqual({ reason: "threads-changed", status: "changed" });
});

test("collected thread observations retain identity and derive the evaluator count", async () => {
  const result = collected(
    await collect(
      pass({
        threads: [
          observedPage([
            threadResponse(),
            threadResponse({ id: "resolved", isResolved: true }),
          ]),
        ],
      })
    )
  );
  expect(result.reviewThreads).toEqual([
    {
      firstAuthor: { id: 7, login: "reviewer", type: "User" },
      id: "thread-0",
      isResolved: false,
    },
    {
      firstAuthor: { id: 7, login: "reviewer", type: "User" },
      id: "resolved",
      isResolved: true,
    },
  ]);
  expect(result.evidence.unresolvedThreads).toBe(1);
});

test("migrated comment authors keep thread identity and unresolved counts without attribution", async () => {
  const result = collected(
    await collect(
      pass({
        threads: [
          observedPage([
            threadResponse({
              comments: {
                nodes: [
                  { author: { __typename: "Mannequin", login: "imported" } },
                ],
              },
            }),
          ]),
        ],
      })
    )
  );
  expect(result.reviewThreads).toEqual([
    { firstAuthor: null, id: "thread-0", isResolved: false },
  ]);
  expect(result.evidence.unresolvedThreads).toBe(1);
});

test("duplicate thread identities across pages cannot establish complete collection", async () => {
  expect(
    await collect(
      pass({
        threads: [
          observedPage([threadResponse()], {
            endCursor: "cursor-1",
            hasNextPage: true,
          }),
          observedPage([threadResponse()]),
        ],
      })
    )
  ).toMatchObject({
    path: "threads.data.repository.pullRequest.reviewThreads.nodes[0].id",
    reason: "response-unreadable",
    status: "unreadable",
  });
});

test("repeated pagination cursors cannot establish complete collection", async () => {
  expect(
    await collect(
      pass({
        threads: [
          observedPage([threadResponse()], {
            endCursor: "cursor-1",
            hasNextPage: true,
          }),
          observedPage([threadResponse({ id: "other" })], {
            endCursor: "cursor-1",
            hasNextPage: true,
          }),
        ],
      })
    )
  ).toMatchObject({
    path: "threads.data.repository.pullRequest.reviewThreads.pageInfo.endCursor",
    status: "unreadable",
  });
});

test("pagination boundaries may change when the complete ordered observations agree", async () => {
  const first = threadResponse();
  const second = threadResponse({ id: "other", isResolved: true });
  const result = collected(
    await collect(
      pass({ threads: [observedPage([first, second])] }),
      pass({
        threads: [
          observedPage([first], { endCursor: "cursor-1", hasNextPage: true }),
          observedPage([second]),
        ],
      })
    )
  );
  expect(result.reviewThreads).toHaveLength(2);
  expect(result.evidence.unresolvedThreads).toBe(1);
});

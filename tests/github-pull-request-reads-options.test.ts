import { expect, test } from "bun:test";

import {
  collectPullRequest,
  GitHubReadError,
  githubPullRequestReads,
} from "../src/index.ts";
import type {
  GitHubPullRequestReadsOptions,
  GitHubReadFailure,
  PullRequestReads,
} from "../src/index.ts";
import { at, provenance, REPOSITORY, subject } from "./evidence-fixtures.ts";
import {
  BASE,
  commentPageResponse,
  HEAD,
  issueCommentResponse,
  pullRequestResponse,
  reviewRequestedEvent,
  reviewResponse,
  threadPageResponse,
} from "./github-fixtures.ts";
import {
  always,
  API,
  BODY_MARKER,
  failure,
  fake,
  GRAPHQL,
  graphql,
  HEADER_MARKER,
  json,
  nextLink,
  options,
  PULL,
  raw,
  READS,
  reviewsPage,
  SERVED,
  timelinePage,
  TOKEN,
  UNDERLYING,
  urls,
} from "./github-pull-request-reads-fixtures.ts";
import type { Fetch, Reply } from "./github-pull-request-reads-fixtures.ts";
/** Answers only when the request's signal aborts, as a stalled connection would. */
const stalled: Reply = (request) => {
  const { promise, reject } = Promise.withResolvers<Response>();
  if (!request.signal) {
    throw new Error("no signal");
  }
  request.signal.addEventListener("abort", () => {
    reject(new Error(UNDERLYING));
  });
  return promise;
};

test.each(READS)(
  "%s() fails as timed-out when a request outlasts timeoutMs",
  async (_name, read) => {
    const { fetch, requests } = fake(stalled);
    const error = await failure(() =>
      read(githubPullRequestReads(options(fetch, { timeoutMs: 5 })))
    );
    expect(error.message).toBe("timed-out");
    expect(requests).toHaveLength(1);
  }
);

test("a body that stalls past timeoutMs fails as timed-out", async () => {
  const { fetch } = fake((request) => {
    const response = Response.json([], { headers: { Date: SERVED } });
    Object.defineProperty(response, "text", { value: () => stalled(request) });
    return response;
  });
  const error = await failure(() =>
    githubPullRequestReads(options(fetch, { timeoutMs: 5 })).reviews()
  );
  expect(error.message).toBe("timed-out");
});

test("each request has its own timeout signal, not yet aborted", async () => {
  const { fetch, requests } = fake(
    json([], nextLink(reviewsPage(2))),
    json([], nextLink(reviewsPage(3))),
    json([])
  );
  const aborted: boolean[] = [];
  const watching: Fetch = (url, init) => {
    aborted.push(init.signal?.aborted ?? true);
    return fetch(url, init);
  };
  await githubPullRequestReads(options(watching)).reviews();
  expect(aborted).toStrictEqual([false, false, false]);
  expect(new Set(requests.map((request) => request.signal)).size).toBe(3);
});

test.each(READS)(
  "%s() fails on a body that is not JSON",
  async (_name, read) => {
    for (const body of ["", `<html>${BODY_MARKER}</html>`, `[{"id": 1},`]) {
      const { fetch } = fake(raw(body));
      // oxlint-disable-next-line no-await-in-loop -- Each body is checked in turn.
      const error = await failure(() =>
        read(githubPullRequestReads(options(fetch)))
      );
      expect(error.message).toBe("response-unreadable");
    }
  }
);

test("a body that cannot be read fails as a failed request", async () => {
  const { fetch } = fake(() => {
    const response = Response.json([], { headers: { Date: SERVED } });
    Object.defineProperty(response, "text", {
      value: () => Promise.reject(new Error(UNDERLYING)),
    });
    return response;
  });
  const error = await failure(() =>
    githubPullRequestReads(options(fetch)).reviews()
  );
  expect(error.message).toBe("request-failed");
});

/** Every failure this transport has, each answered with secrets it must not repeat. */
const leaky: [string, string, (reads: PullRequestReads) => Promise<unknown>][] =
  [
    ["request-failed 401", "status", (reads) => reads.pullRequest()],
    ["request-failed 500", "status", (reads) => reads.reviewThreads(null)],
    ["request-failed", "rejected", (reads) => reads.reviews()],
    ["timed-out", "stalled", (reads) => reads.timeline()],
    ["redirected", "redirected", (reads) => reads.pullRequest()],
    ["response-unreadable", "text", (reads) => reads.pullRequest()],
    ["date-header-unreadable", "date", (reads) => reads.pullRequest()],
    ["page-not-a-list", "object", (reads) => reads.reviews()],
    ["pages-exceeded", "endless", (reads) => reads.timeline()],
  ];

const secretHeaders = {
  Date: SERVED,
  Link: `<${API}/x?secret=${HEADER_MARKER}>; rel="next"`,
  "X-GitHub-Request-Id": HEADER_MARKER,
};

const leakyReplies: Record<string, (code: string) => Reply> = {
  date: () => json(pullRequestResponse(), { Date: HEADER_MARKER }),
  endless: () => json([{ note: BODY_MARKER }], secretHeaders),
  object: () => json({ message: BODY_MARKER, token: TOKEN }, secretHeaders),
  redirected: () => () => {
    const response = Response.json(
      { message: BODY_MARKER },
      { headers: secretHeaders }
    );
    Object.defineProperty(response, "redirected", { value: true });
    return response;
  },
  rejected: () => () =>
    Promise.reject(new Error(`${UNDERLYING} Bearer ${TOKEN}`)),
  stalled: () => stalled,
  status: (code) =>
    json(
      { message: BODY_MARKER, token: TOKEN },
      secretHeaders,
      Number(code.slice("request-failed ".length))
    ),
  text: () => raw(`${BODY_MARKER} ${TOKEN}`, secretHeaders),
};

test.each(leaky)(
  "a %p failure from a %s response carries no token, body, header, query or underlying message",
  async (code, kind, read) => {
    const reply = leakyReplies[kind]?.(code);
    if (reply === undefined) {
      throw new Error("unknown reply kind");
    }
    const error = await failure(() =>
      read(githubPullRequestReads(options(always(reply), { timeoutMs: 5 })))
    );
    expect(error.message).toBe(code);
    expect(error.name).toBe("GitHubReadError");
    expect(error.cause).toBeUndefined();
    const own = Object.getOwnPropertyNames(error).map(
      (name) => `${name}=${String(Reflect.get(error, name))}`
    );
    const seen = [String(error), error.message, JSON.stringify(error), ...own];
    for (const text of seen) {
      for (const secret of [
        TOKEN,
        "Bearer",
        BODY_MARKER,
        HEADER_MARKER,
        UNDERLYING,
        "per_page",
        "api.github.com",
      ]) {
        expect(text).not.toContain(secret);
      }
    }
    expect(Object.keys(error).toSorted()).toStrictEqual([
      "code",
      "name",
      "status",
    ]);
  }
);

test.each<[string, Partial<GitHubPullRequestReadsOptions>]>([
  ["a repository with three parts", { repository: "owner/repo/extra" }],
  ["a repository that climbs", { repository: "../x" }],
  ["a repository named ..", { repository: "owner/.." }],
  ["a repository owned by .", { repository: "./repo" }],
  ["a repository named .", { repository: "owner/." }],
  ["an empty repository", { repository: "" }],
  ["a repository with no name", { repository: "owner/" }],
  ["a repository with no owner", { repository: "/repo" }],
  ["a repository with no slash", { repository: "owner" }],
  ["a repository with a query", { repository: "owner/repo?page=2" }],
  ["a repository with a fragment", { repository: "owner/repo#x" }],
  ["a repository with an escape", { repository: "owner/repo%2Fextra" }],
  ["a repository with a space", { repository: "owner/re po" }],
  ["a repository with a trailing newline", { repository: "owner/repo\n" }],
  ["a repository with a host", { repository: "evil.example@x/y:z" }],
  ["a repository with a backslash", { repository: String.raw`owner\repo/x\y` }],
  ["a repository with a Cyrillic letter", { repository: "owner/r\u0435po" }],
  ["an owner with a Cyrillic letter", { repository: "\u043Ewner/repo" }],
  ["a repository with a full-width letter", { repository: "owner/\uFF52epo" }],
  ["a repository with a full-width digit", { repository: "owner/repo\uFF11" }],
  // The Kelvin sign is a letter only to a pattern that ignores case.
  ["a repository with a Kelvin sign", { repository: "\u212Aelvin/repo" }],
  ["pull request 0", { pullRequest: 0 }],
  ["a negative pull request", { pullRequest: -3 }],
  ["a fractional pull request", { pullRequest: 1.5 }],
  ["a pull request that is not a number", { pullRequest: Number.NaN }],
  ["an unbounded pull request", { pullRequest: Number.POSITIVE_INFINITY }],
  ["an unsafe pull request", { pullRequest: 2 ** 53 }],
  ["an empty token", { token: "" }],
  ["a token with a space", { token: "ghp_abc def" }],
  ["a token with a newline", { token: "ghp_abc\ndef" }],
  ["a token with a trailing newline", { token: `${TOKEN}\n` }],
  ["a token outside ASCII", { token: "ghp_abcé" }],
  ["timeoutMs 0", { timeoutMs: 0 }],
  ["a negative timeoutMs", { timeoutMs: -1 }],
  ["a fractional timeoutMs", { timeoutMs: 0.5 }],
  ["an unbounded timeoutMs", { timeoutMs: Number.POSITIVE_INFINITY }],
  ["maxPages 0", { maxPages: 0 }],
  ["a negative maxPages", { maxPages: -2 }],
  ["a fractional maxPages", { maxPages: 2.5 }],
  ["a maxPages that is not a number", { maxPages: Number.NaN }],
])(
  "%s is rejected at construction with a fixed message and no request",
  (_name, overrides) => {
    const { fetch, requests } = fake();
    let thrown: unknown = null;
    try {
      githubPullRequestReads(options(fetch, overrides));
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(GitHubReadError);
    expect(String(thrown)).toBe("GitHubReadError: options-invalid");
    expect(requests).toHaveLength(0);
  }
);

test.each<[string, Record<string, unknown>]>([
  ["a missing repository", { repository: undefined }],
  ["a null repository", { repository: null }],
  ["a number for the repository", { repository: 12 }],
  ["an array for the repository", { repository: ["example/project"] }],
  ["an object for the repository", { repository: { owner: "example" } }],
  ["a missing token", { token: undefined }],
  ["a null token", { token: null }],
  ["a number for the token", { token: 123_456 }],
  ["an array for the token", { token: [TOKEN] }],
  ["a missing fetch", { fetch: undefined }],
  ["a null fetch", { fetch: null }],
  ["a string for fetch", { fetch: "fetch" }],
  ["an object for fetch", { fetch: {} }],
  ["a string for the pull request", { pullRequest: "12" }],
  ["a string for timeoutMs", { timeoutMs: "1000" }],
  ["a string for maxPages", { maxPages: "5" }],
])(
  "%s, from a caller that breaks the types, is rejected at construction and no request is made",
  (_name, overrides) => {
    const { fetch, requests } = fake();
    // Object.assign lets a wrongly typed value in, as untyped code would.
    const given: GitHubPullRequestReadsOptions = Object.assign(
      options(fetch),
      overrides
    );
    let thrown: unknown = null;
    try {
      githubPullRequestReads(given);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(GitHubReadError);
    expect(String(thrown)).toBe("GitHubReadError: options-invalid");
    expect(requests).toHaveLength(0);
  }
);

test("valid options make no request until a read is called", () => {
  const { fetch, requests } = fake();
  const reads = githubPullRequestReads(options(fetch));
  expect(Object.keys(reads).toSorted()).toStrictEqual([
    "issueComments",
    "pullRequest",
    "reviewThreads",
    "reviews",
    "scopedReviewThreads",
    "scopedReviews",
    "scopedThreadComments",
    "timeline",
  ]);
  expect(requests).toHaveLength(0);
});

test("the options are taken at construction, so changing them later changes no request of any read", async () => {
  const { fetch, requests } = fake(
    json(pullRequestResponse()),
    json([{ id: 1 }], nextLink(timelinePage(2))),
    json([{ id: 2 }]),
    json(threadPageResponse([])),
    json([{ id: 3 }], nextLink(reviewsPage(2))),
    json([{ id: 4 }], nextLink(reviewsPage(3))),
    json([{ id: 5 }])
  );
  const later = fake(json([]), json([]), json([]), json([]));
  const given = options(fetch, { maxPages: 2 });
  const reads = githubPullRequestReads(given);
  given.repository = "other/repository";
  given.pullRequest = 99;
  given.token = "ghp_changed";
  given.fetch = later.fetch;
  given.maxPages = 5;
  given.timeoutMs = 1;
  await reads.pullRequest();
  expect(await reads.timeline()).toStrictEqual([{ id: 1 }, { id: 2 }]);
  await reads.reviewThreads(null);
  // The bound given at construction still applies: two pages, not five.
  const bounded = await failure(() => reads.reviews());
  expect(bounded.message).toBe("pages-exceeded");
  expect(urls(requests)).toStrictEqual([
    PULL,
    timelinePage(1),
    timelinePage(2),
    GRAPHQL,
    reviewsPage(1),
    reviewsPage(2),
  ]);
  expect(graphql(at(requests, 3)).variables).toStrictEqual({
    cursor: null,
    name: "project",
    number: 12,
    owner: "example",
  });
  for (const request of requests) {
    expect(request.headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
  }
  expect(later.requests).toHaveLength(0);
});

test("the timeout given at construction applies after timeoutMs is changed", async () => {
  const { fetch, requests } = fake(stalled);
  const given = options(fetch, { timeoutMs: 5 });
  const reads = githubPullRequestReads(given);
  given.timeoutMs = 3_600_000;
  const error = await failure(() => reads.pullRequest());
  expect(error.message).toBe("timed-out");
  expect(requests).toHaveLength(1);
});

test.each<[string, unknown]>([
  ["another repository", "other/repository"],
  ["a value that is not a string", 12],
])(
  "a repository that reads as example/project once and as %s afterwards is read once, and every request is for example/project",
  async (_name, afterwards) => {
    const { fetch, requests } = fake(
      json(pullRequestResponse()),
      json([]),
      json([]),
      json(threadPageResponse([]))
    );
    const given = options(fetch);
    let taken = 0;
    Object.defineProperty(given, "repository", {
      get: (): unknown => {
        taken += 1;
        return taken === 1 ? REPOSITORY : afterwards;
      },
    });
    const reads = githubPullRequestReads(given);
    await reads.pullRequest();
    await reads.timeline();
    await reads.reviews();
    await reads.reviewThreads(null);
    expect(urls(requests)).toStrictEqual([
      PULL,
      timelinePage(1),
      reviewsPage(1),
      GRAPHQL,
    ]);
    expect(graphql(at(requests, 3)).variables).toStrictEqual({
      cursor: null,
      name: "project",
      number: 12,
      owner: "example",
    });
    expect(taken).toBe(1);
  }
);

test("every option is read exactly once, at construction, and by no read afterwards", async () => {
  const { fetch, requests } = fake(
    json(pullRequestResponse()),
    json([{ id: 1 }], nextLink(timelinePage(2))),
    json([{ id: 2 }]),
    json([]),
    json(threadPageResponse([]))
  );
  const source = options(fetch);
  const given = options(fetch);
  const taken: Record<string, number> = {};
  for (const key of Object.keys(source)) {
    Object.defineProperty(given, key, {
      get: (): unknown => {
        taken[key] = (taken[key] ?? 0) + 1;
        return Reflect.get(source, key);
      },
    });
  }
  const once = {
    fetch: 1,
    maxPages: 1,
    pullRequest: 1,
    repository: 1,
    timeoutMs: 1,
    token: 1,
  };
  const reads = githubPullRequestReads(given);
  expect(taken).toStrictEqual(once);
  await reads.pullRequest();
  await reads.timeline();
  await reads.reviews();
  await reads.reviewThreads(null);
  expect(requests).toHaveLength(5);
  expect(taken).toStrictEqual(once);
});

test("a failure's code is one of the exported codes", async () => {
  const { fetch } = fake(json([], {}, 404));
  const error = await failure(() =>
    githubPullRequestReads(options(fetch)).reviews()
  );
  const code: GitHubReadFailure = error.code;
  expect(code).toBe("request-failed");
  expect(error.status).toBe(404);
});

test("the global fetch has the shape the fetch option takes", () => {
  // Assigned and never called: no test makes a network request.
  const real: Fetch = fetch;
  expect(typeof real).toBe("function");
});

const BEFORE = "2026-01-01T00:00:00Z";
const EARLY = "2026-01-01T00:05:00Z";
const APPROVED = "2026-01-01T00:10:00Z";
const READ = "Thu, 01 Jan 2026 01:00:00 GMT";

/** GitHub as the fake `fetch` serves it: raw fixtures by URL, lists over two pages. */
const github = (requests: string[]): Fetch => {
  const answers: Record<string, Reply> = {
    [PULL]: json(
      pullRequestResponse({ requested_reviewers: [], requested_teams: [] }),
      { Date: READ }
    ),
    [reviewsPage(1)]: json(
      [reviewResponse({ id: 899, state: "COMMENTED", submitted_at: EARLY })],
      nextLink(reviewsPage(2))
    ),
    [reviewsPage(2)]: json([reviewResponse({ submitted_at: APPROVED })]),
    [timelinePage(1)]: json(
      [{ created_at: EARLY, event: "labeled", id: 399 }],
      nextLink(timelinePage(2))
    ),
    [timelinePage(2)]: json([reviewRequestedEvent()]),
  };
  const threads: Record<string, Reply> = {
    "cursor-1": json(threadPageResponse([false], undefined, "second")),
    null: json(
      threadPageResponse([true, false], {
        endCursor: "cursor-1",
        hasNextPage: true,
      })
    ),
  };
  return always((request) => {
    const reply =
      request.url === GRAPHQL
        ? threads[String(graphql(request).variables.cursor)]
        : answers[request.url];
    requests.push(`${request.method} ${request.url}`);
    return (reply ?? json({ message: "Not Found" }, {}, 404))(request);
  });
};

const collection = (maxPages: number, requests: string[] = []) =>
  collectPullRequest(
    {
      holdLabel: "forge:hold",
      ledger: {
        observedRevision: { baseSha: BASE, headSha: HEAD, observedAt: BEFORE },
        requiredReviewers: [],
        reviewBindings: {},
      },
      maxThreadPages: 5,
      provenance: provenance("collector"),
      pullRequest: 12,
      repository: REPOSITORY,
    },
    githubPullRequestReads(options(github(requests), { maxPages }))
  );

test("the real collector collects a pull request through these reads", async () => {
  const requests: string[] = [];
  const result = await collection(2, requests);
  const reviewer = "reviewer (user 7)";
  expect(result).toMatchObject({
    evidence: {
      assignments: { recorded: true, requiredReviewers: [reviewer] },
      humanReviews: [{ reviewer, state: "approved", subject: subject(12) }],
      mergeAuthorized: true,
      mergeable: true,
      open: true,
      subject: subject(12),
      unresolvedThreads: 2,
    },
    ledger: {
      reviewBindings: { "900": { observedAt: BEFORE, submittedAt: APPROVED } },
    },
    status: "collected",
  });
  const reviews = [`GET ${reviewsPage(1)}`, `GET ${reviewsPage(2)}`];
  const rest = [
    `GET ${timelinePage(1)}`,
    `GET ${timelinePage(2)}`,
    `POST ${GRAPHQL}`,
    `POST ${GRAPHQL}`,
  ];
  expect(requests).toStrictEqual([
    ...reviews,
    `GET ${PULL}`,
    ...rest,
    `GET ${PULL}`,
    ...reviews,
    ...rest,
  ]);
});

test("the real collector reports a list cut off by maxPages as unavailable, never as a shorter list", async () => {
  expect(await collection(1)).toStrictEqual({
    reason: "read-failed",
    status: "unavailable",
  });
});

test("issueComments posts a fixed GraphQL query with complete comment identity and current editor", async () => {
  const body = commentPageResponse([issueCommentResponse()]);
  const fixture = fake(json(body), json(body));
  const reads = githubPullRequestReads(options(fixture.fetch));
  expect(await reads.issueComments(null)).toEqual(body);
  await reads.issueComments("cursor with $hostile syntax");
  const first = at(fixture.requests);
  const next = at(fixture.requests, 1);
  expect(first).toMatchObject({
    cache: "no-store",
    method: "POST",
    redirect: "error",
    url: GRAPHQL,
  });
  expect(first.headers.get("Authorization")).toBe(`Bearer ${TOKEN}`);
  expect(first.headers.get("Content-Type")).toBe("application/json");
  expect(graphql(first).variables).toEqual({
    cursor: null,
    name: "project",
    number: 12,
    owner: "example",
  });
  expect(graphql(next).variables.cursor).toBe("cursor with $hostile syntax");
  expect(graphql(first).query).toBe(graphql(next).query);
  for (const field of [
    "followRenames: false",
    "comments(first: 100, after: $cursor)",
    "id databaseId url body updatedAt lastEditedAt",
    "author {",
    "editor {",
    "__typename login",
    "... on User { databaseId }",
    "... on Bot { databaseId }",
    "pageInfo { hasNextPage endCursor }",
  ]) {
    expect(graphql(first).query).toContain(field);
  }
  expect(first.body).not.toContain(TOKEN);
  expect(first.url).not.toContain(TOKEN);
});

test("comment GraphQL errors reach the parser while transport failures sanitize response content", async () => {
  const body = { errors: [{ message: BODY_MARKER }] };
  const first = fake(json(body));
  expect(
    await githubPullRequestReads(options(first.fetch)).issueComments(null)
  ).toEqual(body);
  const second = fake(raw(BODY_MARKER, {}, 500));
  const error = await failure(() =>
    githubPullRequestReads(options(second.fetch)).issueComments(null)
  );
  expect(error.code).toBe("request-failed");
  expect(error.status).toBe(500);
  expect(JSON.stringify(error)).not.toContain(BODY_MARKER);
  expect(JSON.stringify(error)).not.toContain(TOKEN);
});

import { expect, test } from "bun:test";

import { githubPullRequestReads } from "../src/index.ts";
import { at } from "./evidence-fixtures.ts";
import {
  pullRequestResponse,
  reviewRequestedEvent,
  reviewResponse,
  threadPageResponse,
} from "./github-fixtures.ts";
import {
  API,
  BODY_MARKER,
  failure,
  fake,
  GRAPHQL,
  graphql,
  json,
  nextLink,
  options,
  PULL,
  READS,
  reviewsPage,
  SERVED,
  SERVED_AT,
  timelinePage,
  TOKEN,
  UNDERLYING,
  urls,
} from "./github-pull-request-reads-fixtures.ts";

test("pullRequest() GETs the pull request and returns its body with the response's Date as servedAt", async () => {
  const { fetch, requests } = fake(json(pullRequestResponse()));
  const result = await githubPullRequestReads(options(fetch)).pullRequest();
  expect(result).toStrictEqual({
    body: pullRequestResponse(),
    servedAt: SERVED_AT,
  });
  expect(requests).toHaveLength(1);
  expect(at(requests)).toMatchObject({ body: null, method: "GET", url: PULL });
});

test("timeline() GETs the first page of the issue timeline", async () => {
  const { fetch, requests } = fake(json([reviewRequestedEvent()]));
  const result = await githubPullRequestReads(options(fetch)).timeline();
  expect(result).toStrictEqual([reviewRequestedEvent()]);
  expect(requests).toHaveLength(1);
  expect(at(requests)).toMatchObject({
    body: null,
    method: "GET",
    url: timelinePage(1),
  });
});

test("reviews() GETs the first page of the pull request's reviews", async () => {
  const { fetch, requests } = fake(json([reviewResponse()]));
  const result = await githubPullRequestReads(options(fetch)).reviews();
  expect(result).toStrictEqual([reviewResponse()]);
  expect(requests).toHaveLength(1);
  expect(at(requests)).toMatchObject({
    body: null,
    method: "GET",
    url: reviewsPage(1),
  });
});

test("reviewThreads() POSTs the thread query with the repository, number and cursor as variables", async () => {
  const { fetch, requests } = fake(json(threadPageResponse([true, false])));
  const reads = githubPullRequestReads(options(fetch));
  expect(await reads.reviewThreads(null)).toStrictEqual(
    threadPageResponse([true, false])
  );
  expect(requests).toHaveLength(1);
  expect(at(requests)).toMatchObject({ method: "POST", url: GRAPHQL });
  const sent = graphql(at(requests));
  expect(sent.keys.toSorted()).toStrictEqual(["query", "variables"]);
  expect(sent.variables).toStrictEqual({
    cursor: null,
    name: "project",
    number: 12,
    owner: "example",
  });
  for (const part of [
    "$owner: String!",
    "$name: String!",
    "$number: Int!",
    "$cursor: String",
    "repository(owner: $owner, name: $name, followRenames: false)",
    "pullRequest(number: $number)",
    "reviewThreads(first: 100, after: $cursor)",
    "isResolved",
    "comments(first: 1)",
    "__typename",
    "login",
    "... on User { databaseId }",
    "... on Bot { databaseId }",
    "pageInfo { hasNextPage endCursor }",
  ]) {
    expect(sent.query).toContain(part);
  }
});

test("the thread query asks GitHub not to follow a repository rename, as a literal on the repository field", async () => {
  const { fetch, requests } = fake(json(threadPageResponse([])));
  await githubPullRequestReads(options(fetch)).reviewThreads("cursor-1");
  const sent = graphql(at(requests));
  expect(sent.query).toMatch(/\brepository\([^)]*\bfollowRenames: false\)/u);
  expect(sent.query.match(/followRenames/gu)).toHaveLength(1);
  expect(Object.keys(sent.variables).toSorted()).toStrictEqual([
    "cursor",
    "name",
    "number",
    "owner",
  ]);
});

test("the thread query text is the same for every repository, number and cursor", async () => {
  const hostile = '") { viewer { login } } #';
  const first = fake(json(threadPageResponse([])));
  const second = fake(json(threadPageResponse([])));
  await githubPullRequestReads(options(first.fetch)).reviewThreads(null);
  await githubPullRequestReads(
    options(second.fetch, { pullRequest: 7341, repository: "Other-Org/a.b_c" })
  ).reviewThreads(hostile);
  const sent = graphql(at(second.requests));
  expect(sent.query).toBe(graphql(at(first.requests)).query);
  expect(sent.variables).toStrictEqual({
    cursor: hostile,
    name: "a.b_c",
    number: 7341,
    owner: "Other-Org",
  });
  for (const value of ["Other-Org", "a.b_c", "7341", "viewer"]) {
    expect(sent.query).not.toContain(value);
  }
  expect(urls(second.requests)).toStrictEqual([GRAPHQL]);
});

test("reviewThreads() returns the response body as it is, errors included", async () => {
  const body = { data: null, errors: [{ message: "Could not resolve" }] };
  const { fetch } = fake(json(body));
  const reads = githubPullRequestReads(options(fetch));
  expect(await reads.reviewThreads("cursor-1")).toStrictEqual(body);
});

test("every request goes to api.github.com for the configured repository and number, with the required headers and no redirects", async () => {
  const { fetch, requests } = fake(
    json(pullRequestResponse()),
    json([], nextLink(timelinePage(2))),
    json([]),
    json([], nextLink(reviewsPage(2))),
    json([]),
    json(threadPageResponse([]))
  );
  const reads = githubPullRequestReads(
    options(fetch, { pullRequest: 7341, repository: "Other-Org/a.b_c" })
  );
  await reads.pullRequest();
  await reads.timeline();
  await reads.reviews();
  await reads.reviewThreads("cursor-1");
  const rest = `${API}/repos/Other-Org/a.b_c`;
  expect(urls(requests)).toStrictEqual([
    `${rest}/pulls/7341`,
    `${rest}/issues/7341/timeline?per_page=100&page=1`,
    `${rest}/issues/7341/timeline?per_page=100&page=2`,
    `${rest}/pulls/7341/reviews?per_page=100&page=1`,
    `${rest}/pulls/7341/reviews?per_page=100&page=2`,
    GRAPHQL,
  ]);
  for (const request of requests) {
    const post = request.method === "POST";
    expect(request.url.startsWith(`${API}/`)).toBe(true);
    expect(new URL(request.url).origin).toBe(API);
    expect(request.redirect).toBe("error");
    expect(request.cache).toBe("no-store");
    expect(request.signal).toBeInstanceOf(AbortSignal);
    expect(Object.fromEntries(request.headers)).toStrictEqual({
      accept: "application/vnd.github+json",
      authorization: `Bearer ${TOKEN}`,
      "cache-control": "no-cache",
      ...(post ? { "content-type": "application/json" } : {}),
      "user-agent": "forge",
      "x-github-api-version": "2026-03-10",
    });
  }
});

test("the token appears only in the Authorization header and never in a URL, a request body or a returned value", async () => {
  const { fetch, requests } = fake(
    json(pullRequestResponse()),
    json([]),
    json([]),
    json(threadPageResponse([]))
  );
  const reads = githubPullRequestReads(options(fetch));
  const returned = [
    await reads.pullRequest(),
    await reads.timeline(),
    await reads.reviews(),
    await reads.reviewThreads(null),
  ];
  expect(JSON.stringify(returned)).not.toContain(TOKEN);
  for (const request of requests) {
    expect(request.url).not.toContain(TOKEN);
    expect(request.body ?? "").not.toContain(TOKEN);
    const carriers = [...request.headers]
      .filter(([, value]) => value.includes(TOKEN))
      .map(([name]) => name);
    expect(carriers).toStrictEqual(["authorization"]);
  }
});

/** Other headers that carry a time. None of them says when the response was served. */
const OTHER_TIMES = {
  Age: "86400",
  Expires: "Wed, 01 Jan 2031 00:00:00 GMT",
  "Last-Modified": "Mon, 01 Jan 2018 00:00:00 GMT",
};

test.each([
  ["Thu, 12 Nov 2026 17:07:30 GMT", "2026-11-12T17:07:30Z"],
  // The day name is read for its form and not checked against the date.
  ["Wed, 12 Nov 2026 17:07:30 GMT", "2026-11-12T17:07:30Z"],
  ["Sat, 01 Jan 2000 00:00:00 GMT", "2000-01-01T00:00:00Z"],
  ["Thu, 29 Feb 2024 23:59:59 GMT", "2024-02-29T23:59:59Z"],
  ["Fri, 31 Dec 2032 12:00:01 GMT", "2032-12-31T12:00:01Z"],
])("a Date header of %p gives servedAt %p", async (header, servedAt) => {
  const { fetch } = fake(
    json(pullRequestResponse(), { ...OTHER_TIMES, Date: header })
  );
  const result = await githubPullRequestReads(options(fetch)).pullRequest();
  expect(result.servedAt).toBe(servedAt);
});

test("servedAt is each response's own Date header, not a clock and not an earlier response's", async () => {
  const { fetch } = fake(
    json(pullRequestResponse(), {
      ...OTHER_TIMES,
      Date: "Sat, 01 Jan 2000 00:00:00 GMT",
    }),
    json(pullRequestResponse(), {
      ...OTHER_TIMES,
      Date: "Fri, 31 Dec 2032 12:00:01 GMT",
    })
  );
  const reads = githubPullRequestReads(options(fetch));
  const year = new Date().getUTCFullYear();
  const first = await reads.pullRequest();
  const second = await reads.pullRequest();
  expect(first.servedAt).toBe("2000-01-01T00:00:00Z");
  expect(second.servedAt).toBe("2032-12-31T12:00:01Z");
  expect(first.servedAt.startsWith(String(year))).toBe(false);
  expect(second.servedAt.startsWith(String(year))).toBe(false);
});

test.each([
  "",
  "   ",
  "not a date",
  "2026-11-12T17:07:30Z",
  "1794503250",
  "Thu, 12 Nov 2026 17:07:30",
  "Thu, 12 Nov 2026 17:07:30 UTC",
  "Thu, 12 Nov 2026 17:07:30 PST",
  "Thu, 12 Nov 2026 17:07:30 +0100",
  "Thu, 12 Nov 2026 17:07:30.500 GMT",
  "Thu, 12 Nov 2026 17:07 GMT",
  "Thu, 12 Nov 2026 24:00:00 GMT",
  "Thu, 12 Nov 2026 17:07:60 GMT",
  "Mon, 30 Feb 2026 00:00:00 GMT",
  "Thu, 12 Foo 2026 17:07:30 GMT",
  "Thu, 2 Nov 2026 17:07:30 GMT",
  "thu, 12 nov 2026 17:07:30 gmt",
  "12 Nov 2026 17:07:30 GMT",
  "Thursday, 12-Nov-26 17:07:30 GMT",
  "Thu Nov 12 17:07:30 2026",
  "Thu, 12 Nov 2026 17:07:30 GMT, Thu, 12 Nov 2026 17:07:31 GMT",
])("a Date header of %p fails the pull request read", async (header) => {
  const { fetch } = fake(
    json(pullRequestResponse(), { ...OTHER_TIMES, Date: header })
  );
  const error = await failure(() =>
    githubPullRequestReads(options(fetch)).pullRequest()
  );
  expect(error.message).toBe("date-header-unreadable");
});

test("a pull request response with no Date header fails, whatever other times it carries", async () => {
  const { fetch } = fake(
    () => Response.json(pullRequestResponse()),
    () => Response.json(pullRequestResponse(), { headers: OTHER_TIMES })
  );
  const reads = githubPullRequestReads(options(fetch));
  const bare = await failure(() => reads.pullRequest());
  const timed = await failure(() => reads.pullRequest());
  expect(bare.message).toBe("date-header-unreadable");
  expect(timed.message).toBe("date-header-unreadable");
});

test("three pages are joined in order and the list stops at the page with no next link", async () => {
  const { fetch, requests } = fake(
    json([{ id: 1 }, { id: 2 }], nextLink(reviewsPage(2))),
    json([{ id: 3 }], nextLink(reviewsPage(3))),
    json([{ id: 4 }, { id: 5 }])
  );
  const result = await githubPullRequestReads(options(fetch)).reviews();
  expect(result).toStrictEqual([
    { id: 1 },
    { id: 2 },
    { id: 3 },
    { id: 4 },
    { id: 5 },
  ]);
  expect(urls(requests)).toStrictEqual([
    reviewsPage(1),
    reviewsPage(2),
    reviewsPage(3),
  ]);
});

test("the timeline is paged the same way", async () => {
  const { fetch, requests } = fake(
    json([{ event: "labeled" }], nextLink(timelinePage(2))),
    json([{ event: "closed" }])
  );
  const result = await githubPullRequestReads(options(fetch)).timeline();
  expect(result).toStrictEqual([{ event: "labeled" }, { event: "closed" }]);
  expect(urls(requests)).toStrictEqual([timelinePage(1), timelinePage(2)]);
});

test.each([
  "https://evil.example/repos/example/project/pulls/12/reviews?per_page=100&page=2",
  `${API}/repos/other/repository/pulls/99/reviews?per_page=100&page=2`,
  `${API}/user/emails?page=7`,
  `http://api.github.com/repos/example/project/pulls/12/reviews?page=9`,
  "//evil.example/x",
  "",
])(
  "a next link to %p only causes a request for the computed next page",
  async (target) => {
    const { fetch, requests } = fake(
      json([{ id: 1 }], nextLink(target)),
      json([{ id: 2 }])
    );
    const result = await githubPullRequestReads(options(fetch)).reviews();
    expect(result).toStrictEqual([{ id: 1 }, { id: 2 }]);
    expect(urls(requests)).toStrictEqual([reviewsPage(1), reviewsPage(2)]);
  }
);

test.each([
  `<${reviewsPage(1)}>; rel="prev"`,
  `<${reviewsPage(1)}>; rel="prev", <${reviewsPage(1)}>; rel="first"`,
  `<${reviewsPage(9)}>; rel="last"`,
  `<${reviewsPage(2)}>; rel="nextish"`,
  `<${reviewsPage(2)}>; rel="nextPage"`,
  `<${reviewsPage(2)}>; rel="_next"`,
  `<${reviewsPage(2)}>; rel="next_"`,
  `<${API}/repos/vercel/next.js/pulls/12/reviews?page=1>; rel="prev"`,
  // Forms the documented rule does not recognise. GitHub sends none of them.
  `<${reviewsPage(2)}>; rel="prev,next"`,
  `<${reviewsPage(2)}>; rel="prev;next"`,
  `<${reviewsPage(2)}>; rel*=UTF-8''next`,
  "",
])("a Link header of %p ends the list", async (link) => {
  const { fetch, requests } = fake(json([{ id: 1 }], { Link: link }));
  const result = await githubPullRequestReads(options(fetch)).reviews();
  expect(result).toStrictEqual([{ id: 1 }]);
  expect(urls(requests)).toStrictEqual([reviewsPage(1)]);
});

test.each([
  `<${reviewsPage(1)}>; rel="prev", <${reviewsPage(3)}>; rel="next", <${reviewsPage(9)}>; rel="last"`,
  `<${reviewsPage(2)}>; rel=next`,
  `<${reviewsPage(2)}>; REL="NEXT"`,
  `<${reviewsPage(2)}>;rel = "next"`,
  `<${reviewsPage(2)}>; rel="last next"`,
  `<${reviewsPage(2)}>; rel="next-page"`,
  // A single quote does not end the value, so this is doubtful, not the end.
  `<${reviewsPage(2)}>; rel='next'`,
  `<${reviewsPage(2)}>; title="more"; rel="next"`,
  // A doubtful header is read as another page, never as the end of the list.
  `<${reviewsPage(2)}; rel="next", <${reviewsPage(9)}>; rel="last"`,
  `<${API}/x?rel=next>; rel="last"`,
])("a Link header of %p means another page", async (link) => {
  const { fetch, requests } = fake(
    json([{ id: 1 }], { Link: link }),
    json([{ id: 2 }])
  );
  const result = await githubPullRequestReads(options(fetch)).reviews();
  expect(result).toStrictEqual([{ id: 1 }, { id: 2 }]);
  expect(urls(requests)).toStrictEqual([reviewsPage(1), reviewsPage(2)]);
});

/** A Link header of exactly `length` characters that names no next page. */
const longLink = (length: number): string => {
  const start = `<${reviewsPage(1)}>; rel="prev"; title="`;
  return `${start}${"a".repeat(length - start.length - 1)}"`;
};

test.each([
  ["rel= repeated to 100,000 characters", "rel=".repeat(25_000)],
  ["100,000 characters with no next in them", longLink(100_000)],
  ["one character over the bound", longLink(4097)],
])(
  "a Link header that is %s counts as another page, so the list is never returned short",
  async (_name, link) => {
    expect(link).not.toContain("next");
    const bounded = fake(json([{ id: 1 }], { Link: link }));
    const error = await failure(() =>
      githubPullRequestReads(options(bounded.fetch, { maxPages: 1 })).reviews()
    );
    expect(error.message).toBe("pages-exceeded");
    expect(bounded.requests).toHaveLength(1);

    const paged = fake(json([{ id: 1 }], { Link: link }), json([{ id: 2 }]));
    const result = await githubPullRequestReads(options(paged.fetch)).reviews();
    expect(result).toStrictEqual([{ id: 1 }, { id: 2 }]);
    expect(urls(paged.requests)).toStrictEqual([
      reviewsPage(1),
      reviewsPage(2),
    ]);
  }
);

test("a Link header of exactly 4096 characters is still read, and ends the list when it names no next page", async () => {
  const link = longLink(4096);
  expect(link).toHaveLength(4096);
  const { fetch, requests } = fake(json([{ id: 1 }], { Link: link }));
  const result = await githubPullRequestReads(
    options(fetch, { maxPages: 1 })
  ).reviews();
  expect(result).toStrictEqual([{ id: 1 }]);
  expect(requests).toHaveLength(1);
});

test.each([1, 2, 3])(
  "a next link on page %p when maxPages is that many fails instead of returning a partial list",
  async (maxPages) => {
    const { fetch, requests } = fake(
      json([{ id: 1 }], nextLink(reviewsPage(2))),
      json([{ id: 2 }], nextLink(reviewsPage(3))),
      json([{ id: 3 }], nextLink(reviewsPage(4))),
      json([{ id: 4 }])
    );
    const error = await failure(() =>
      githubPullRequestReads(options(fetch, { maxPages })).reviews()
    );
    expect(error.message).toBe("pages-exceeded");
    expect(requests).toHaveLength(maxPages);
  }
);

test("a list that ends on exactly the last allowed page is returned whole", async () => {
  const { fetch, requests } = fake(
    json([{ id: 1 }], nextLink(timelinePage(2))),
    json([{ id: 2 }])
  );
  const result = await githubPullRequestReads(
    options(fetch, { maxPages: 2 })
  ).timeline();
  expect(result).toStrictEqual([{ id: 1 }, { id: 2 }]);
  expect(requests).toHaveLength(2);
});

test.each([
  { message: "Not Found" },
  { 0: "first", length: 1 },
  null,
  "[]",
  7,
  true,
])("a list page that is %p and not an array fails", async (body) => {
  const first = fake(json(body));
  const later = fake(json([{ id: 1 }], nextLink(timelinePage(2))), json(body));
  const reads = [
    () => githubPullRequestReads(options(first.fetch)).reviews(),
    () => githubPullRequestReads(options(later.fetch)).timeline(),
  ];
  for (const read of reads) {
    // oxlint-disable-next-line no-await-in-loop -- Each read is checked in turn.
    const error = await failure(read);
    expect(error.message).toBe("page-not-a-list");
  }
});

/** GitHub answers each of these reads with 200, so nothing else is a success. */
const statuses = [
  401, 403, 404, 429, 500, 502, 301, 302, 304, 307, 308, 201, 202, 203, 204,
  206,
];

test.each(
  READS.flatMap(([name, read]) =>
    statuses.map((status) => [name, status, read] as const)
  )
)(
  "%s() fails on status %p and makes no further request",
  async (_name, status, read) => {
    // A 204 and a 304 cannot be built with a body.
    const empty = status === 204 || status === 304;
    const { fetch, requests } = fake(
      () =>
        new Response(empty ? null : JSON.stringify([BODY_MARKER]), {
          headers: {
            Date: SERVED,
            Link: `<${reviewsPage(2)}>; rel="next"`,
            Location: `${API}/repositories/100/pulls/12`,
          },
          status,
        })
    );
    const error = await failure(() =>
      read(githubPullRequestReads(options(fetch)))
    );
    expect(error.message).toBe(`request-failed ${status}`);
    expect(error.status).toBe(status);
    expect(requests).toHaveLength(1);
  }
);

test.each(READS)(
  "%s() fails on a response that followed a redirect",
  async (_name, read) => {
    const { fetch, requests } = fake(() => {
      const response = Response.json(pullRequestResponse(), {
        headers: { Date: SERVED },
      });
      Object.defineProperty(response, "redirected", { value: true });
      return response;
    });
    const error = await failure(() =>
      read(githubPullRequestReads(options(fetch)))
    );
    expect(error.message).toBe("redirected");
    expect(requests).toHaveLength(1);
  }
);

test.each(READS)(
  "%s() fails when fetch rejects or throws",
  async (_name, read) => {
    const rejecting = fake(() => Promise.reject(new Error(UNDERLYING)));
    const throwing = fake(() => {
      throw new TypeError(UNDERLYING);
    });
    for (const { fetch, requests } of [rejecting, throwing]) {
      // oxlint-disable-next-line no-await-in-loop -- Each fetch is checked in turn.
      const error = await failure(() =>
        read(githubPullRequestReads(options(fetch)))
      );
      expect(error.message).toBe("request-failed");
      expect(error.status).toBeNull();
      expect(requests).toHaveLength(1);
    }
  }
);

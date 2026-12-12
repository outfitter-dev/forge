import { expect, test } from "bun:test";

import { readMergeQueue } from "../src/gate-service/github-app.ts";
import { mergeCandidates } from "../src/gate-service/merge-candidate.ts";
import { readMainQueuePolicy } from "../src/gate-service/queue-rules.ts";
import { textBody } from "./fetch-fixtures.ts";
import {
  CANDIDATE,
  coordinatorFixture,
  REPOSITORY,
} from "./gate-coordinator-fixture.ts";
import { optionalRecord } from "./json-fixtures.ts";

const rule = (build: unknown = 1, merge: unknown = 1) => ({
  parameters: { max_entries_to_build: build, max_entries_to_merge: merge },
  type: "merge_queue",
});
const rulesUrl = `https://api.github.com/repos/${REPOSITORY}/rules/branches/main`;
const link = (page: number, relation = "next") =>
  `<${rulesUrl}?per_page=100&page=${page}>; rel="${relation}"`;
const page = (body: unknown, pagination: string | null = null) =>
  Promise.resolve({ body, link: pagination });

test("effective rules replace configuration while entries are read independently", async () => {
  const fx = await coordinatorFixture();
  const requests: string[] = [];
  const result = await readMergeQueue(
    (input, init) => {
      requests.push(input);
      if (input.endsWith("/graphql")) {
        const printed = textBody(init?.body);
        expect(printed).not.toContain("configuration");
        expect(printed).not.toContain("maximumEntriesToBuild");
        expect(printed).toContain("headCommit{oid}");
      }
      if (input.startsWith(rulesUrl)) {
        expect(init?.redirect).toBe("manual");
      }
      return fx.deps.fetch(input, init);
    },
    "fixture-token",
    REPOSITORY
  );
  expect(result.policy).toEqual({ kind: "enabled", singleton: true });
  expect(requests).toEqual([
    "https://api.github.com/graphql",
    `${rulesUrl}?per_page=100&page=1`,
  ]);
  expect(
    mergeCandidates(result.repository, REPOSITORY, result.policy)
  ).toMatchObject([{ failedChecks: [], sha: CANDIDATE }]);
});

test("a rule on a later page is required before concluding the queue is absent", async () => {
  const requested: number[] = [];
  const result = await readMainQueuePolicy((number) => {
    requested.push(number);
    return number === 1
      ? page([{ type: "pull_request" }], link(2))
      : page([rule()], link(1, "prev"));
  });
  expect(requested).toEqual([1, 2]);
  expect(result).toEqual({ kind: "enabled", singleton: true });
});

test("a full page without pagination needs another read to prove completion", async () => {
  const requested: number[] = [];
  const result = await readMainQueuePolicy((number) => {
    requested.push(number);
    return number === 1
      ? page(Array.from({ length: 100 }, () => ({ type: "pull_request" })))
      : page([rule()]);
  });
  expect(requested).toEqual([1, 2]);
  expect(result).toEqual({ kind: "enabled", singleton: true });
});

test.each([
  "malformed",
  link(3, "last"),
  link(3),
  `${link(2)}, ${link(3)}`,
  `${link(2)}, ${link(1, "last")}`,
  `<${rulesUrl}>; rel="next"`,
  `<${rulesUrl}?page=2&page=3>; rel="next"`,
  "x".repeat(4097),
])(
  "malformed or inconsistent explicit pagination cannot prove absence",
  (pagination) => {
    expect(readMainQueuePolicy(() => page([], pagination))).rejects.toThrow(
      "pagination"
    );
  }
);

test("pagination has a fixed request bound", () => {
  const requested: number[] = [];
  expect(
    readMainQueuePolicy((number) => {
      requested.push(number);
      return page([], link(number + 1));
    })
  ).rejects.toThrow("bound");
  expect(requested).toHaveLength(10);
});

test.each([
  null,
  {},
  [null],
  [{}],
  [{ type: "MERGE_QUEUE" }],
  [{ type: "merge_queue" }],
  [rule(undefined, null)],
  [rule("1", 1)],
  [rule(0, 1)],
  [rule(1.5, 1)],
  [rule(), rule()],
])(
  "malformed, missing or duplicate queue rules cannot qualify policy",
  (body) => {
    expect(readMainQueuePolicy(() => page(body))).rejects.toThrow();
  }
);

test.each([
  [2, 1],
  [1, 2],
])(
  "unsupported limits retain an enabled but non-singleton policy",
  async (build, merge) => {
    expect(await readMainQueuePolicy(() => page([rule(build, merge)]))).toEqual(
      { kind: "enabled", singleton: false }
    );
  }
);

test("a complete rule set without a queue supports ordinary PR operation", async () => {
  expect(
    await readMainQueuePolicy(() =>
      page([{ type: "pull_request" }, { type: "required_status_checks" }])
    )
  ).toEqual({ kind: "disabled" });
  const fx = await coordinatorFixture();
  fx.control.queuePresent = false;
  await fx.deliver({
    options: {},
    sha: "a".repeat(40),
    source: "fixture:ordinary",
  });
  expect(fx.posted.at(-1)).toMatchObject({ conclusion: "success" });
});

test.each([true, false])(
  "inconsistent queue and effective rules views remain blocked",
  async (queuePresent) => {
    const fx = await coordinatorFixture();
    fx.control.queuePresent = queuePresent;
    fx.control.queueRulePresent = !queuePresent;
    expect(
      readMergeQueue(fx.deps.fetch, "fixture-token", REPOSITORY)
    ).rejects.toThrow("disagrees");
  }
);

test("an entries permission failure remains separately diagnosable", async () => {
  const fx = await coordinatorFixture();
  expect(
    readMergeQueue(
      (input, init) => {
        if (input.endsWith("/graphql")) {
          return Promise.resolve(
            Response.json({
              data: { repository: { mergeQueue: null } },
              errors: [
                {
                  path: ["repository", "mergeQueue", "entries"],
                  type: "FORBIDDEN",
                },
              ],
            })
          );
        }
        return fx.deps.fetch(input, init);
      },
      "fixture-token",
      REPOSITORY
    )
  ).rejects.toThrow('"path":["repository","mergeQueue","entries"]');
});

test("main rules pagination computes repository-bound targets instead of following Link URLs", async () => {
  const fx = await coordinatorFixture();
  const requested: string[] = [];
  const result = await readMergeQueue(
    (input, init) => {
      requested.push(input);
      if (input === `${rulesUrl}?per_page=100&page=1`) {
        return Promise.resolve(
          Response.json([{ type: "pull_request" }], {
            headers: { Link: '<https://example.com/other?page=2>; rel="next"' },
          })
        );
      }
      if (input === `${rulesUrl}?per_page=100&page=2`) {
        return Promise.resolve(Response.json([rule()]));
      }
      return fx.deps.fetch(input, init);
    },
    "fixture-token",
    REPOSITORY
  );
  expect(result.policy).toEqual({ kind: "enabled", singleton: true });
  expect(requested).toEqual([
    "https://api.github.com/graphql",
    `${rulesUrl}?per_page=100&page=1`,
    `${rulesUrl}?per_page=100&page=2`,
  ]);
});

test("invalid JSON from rules cannot leak response data into error logs", async () => {
  const fx = await coordinatorFixture();
  const error = await readMergeQueue(
    (input, init) =>
      input.includes("/rules/branches/main?")
        ? Promise.resolve(new Response("runtime-response-marker"))
        : fx.deps.fetch(input, init),
    "fixture-token",
    REPOSITORY
  ).catch((error_: unknown) => error_);
  expect(String(error)).toContain("main branch rules response");
  expect(String(error)).not.toContain("runtime-response-marker");
});

test("a duplicate queue rule on a later page cannot reuse an earlier singleton decision", () => {
  expect(
    readMainQueuePolicy((number) =>
      number === 1 ? page([rule()], link(2)) : page([rule()])
    )
  ).rejects.toThrow("ambiguous");
});

test("an incomplete later page cannot reuse an earlier singleton decision", () => {
  expect(
    readMainQueuePolicy((number) =>
      number === 1 ? page([rule()], link(2)) : page(null)
    )
  ).rejects.toThrow("incomplete");
});

test("an explicit null generated head is readable as a waiting entry", async () => {
  const fx = await coordinatorFixture();
  fx.control.queueHead = null;
  const result = await readMergeQueue(
    fx.deps.fetch,
    "fixture-token",
    REPOSITORY
  );
  expect(result.waitingEntries).toBe(1);
  expect(mergeCandidates(result.repository, REPOSITORY, result.policy)).toEqual(
    []
  );
});

test.each([undefined, {}, { oid: "invalid" }])(
  "malformed head shape cannot masquerade as a waiting entry: %j",
  async (headCommit) => {
    const fx = await coordinatorFixture();
    const fetcher: typeof fx.deps.fetch = async (input, init) => {
      const response = await fx.deps.fetch(input, init);
      if (!input.endsWith("/graphql")) {
        return response;
      }
      const body = optionalRecord(await response.json());
      const data = optionalRecord(body.data);
      const repository = optionalRecord(data.repository);
      const mergeQueue = optionalRecord(repository.mergeQueue);
      const entries = optionalRecord(mergeQueue.entries);
      if (!Array.isArray(entries.nodes)) {
        throw new TypeError("Fixture entries missing");
      }
      const entry = optionalRecord(entries.nodes[0]);
      if (Object.keys(entry).length === 0) {
        throw new Error("Fixture entry missing");
      }
      entry.headCommit = headCommit;
      return Response.json(body);
    };
    expect(
      readMergeQueue(fetcher, "fixture-token", REPOSITORY)
    ).rejects.toThrow("classification");
  }
);

test.each([300, 301, 302, 303, 304, 305, 306, 307, 308, 399])(
  "branch rules reject HTTP %i without following the credentialed redirect",
  async (status) => {
    const fx = await coordinatorFixture();
    const requests: string[] = [];
    const fetcher: typeof fx.deps.fetch = (input, init) => {
      requests.push(input);
      if (input.startsWith(rulesUrl)) {
        expect(init?.redirect).toBe("manual");
        return Promise.resolve(
          new Response(null, {
            headers: {
              location: "https://fixture.invalid/redirect-destination",
            },
            status,
          })
        );
      }
      return fx.deps.fetch(input, init);
    };
    expect(
      readMergeQueue(fetcher, "fixture-token", REPOSITORY)
    ).rejects.toThrow(`main branch rules read failed with ${status}`);
    expect(requests).toEqual([
      "https://api.github.com/graphql",
      `${rulesUrl}?per_page=100&page=1`,
    ]);
  }
);

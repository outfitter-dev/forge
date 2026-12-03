import { expect, test } from "bun:test";

import type { BuildkiteStatusWrite } from "../src/buildkite-status-publication.ts";
import {
  GitHubCommitStatusError,
  githubCommitStatusTransport,
} from "../src/github-commit-status-transport.ts";
import type { GitHubCommitStatusOptions } from "../src/github-commit-status-transport.ts";
import { HEAD, pullRequestResponse } from "./github-fixtures.ts";

const repository = "example/project";
const context = "forge/gate";
const token = "SECRET-MARKER";
const producerId = 77;
const root = `https://api.github.com/repos/${repository}`;
const write: BuildkiteStatusWrite = {
  context,
  description: "Forge run-1: pending",
  head: HEAD,
  repository,
  state: "pending",
  targetUrl: "https://buildkite.com/example/project/builds/1",
};
const responseStatus = (overrides: Record<string, unknown> = {}) => ({
  context,
  creator: { id: producerId, type: "Bot" },
  description: write.description,
  id: 60_518_342_951,
  state: write.state,
  target_url: write.targetUrl,
  url: `${root}/statuses/${HEAD}`,
  ...overrides,
});
const create = (
  fetch: GitHubCommitStatusOptions["fetch"],
  overrides: Partial<GitHubCommitStatusOptions> = {}
) =>
  githubCommitStatusTransport({
    context,
    fetch,
    head: HEAD,
    maxPages: 2,
    maxResponseBytes: 16_384,
    producerId,
    repository,
    timeoutMs: 1000,
    token,
    ...overrides,
  });

test("writes only the pinned subject and verifies the authenticated producer response", async () => {
  const requests: { url: string; init: RequestInit }[] = [];
  const transport = create((url, init) => {
    requests.push({ init, url });
    return Promise.resolve(Response.json(responseStatus(), { status: 201 }));
  });
  await transport.write(write);
  const [request] = requests;
  expect(request?.url).toBe(`${root}/statuses/${HEAD}`);
  expect(request?.init.method).toBe("POST");
  expect(request?.init.redirect).toBe("error");
  expect(new Headers(request?.init.headers).get("authorization")).toBe(
    `Bearer ${token}`
  );
  expect(JSON.parse(String(request?.init.body))).toEqual({
    context,
    description: write.description,
    state: write.state,
    target_url: write.targetUrl,
  });
  await expect(
    transport.write({ ...write, head: "b".repeat(40) })
  ).rejects.toThrow(GitHubCommitStatusError);
  expect(requests).toHaveLength(1);
});

test("reads every status page from the fixed origin and selects the approved producer", async () => {
  const urls: string[] = [];
  const transport = create((url) => {
    urls.push(url);
    return Promise.resolve(
      url.endsWith("page=1")
        ? Response.json(
            [responseStatus({ creator: { id: 999, type: "Bot" } })],
            { headers: { link: '<https://evil.invalid>; rel="next"' } }
          )
        : Response.json([responseStatus()])
    );
  });
  expect(await transport.latest()).toEqual(write);
  expect(urls).toEqual([
    `${root}/commits/${HEAD}/statuses?per_page=100&page=1`,
    `${root}/commits/${HEAD}/statuses?per_page=100&page=2`,
  ]);
});

test("collects all open PR pages and fetches full detail only for matching heads", async () => {
  const urls: string[] = [];
  const transport = create((url) => {
    urls.push(url);
    if (url.endsWith("/pulls/12")) {
      return Promise.resolve(Response.json(pullRequestResponse()));
    }
    return Promise.resolve(
      url.endsWith("page=1")
        ? Response.json([{ head: { sha: "c".repeat(40) }, number: 1 }], {
            headers: { link: '<ignored>; rel="next"' },
          })
        : Response.json([{ head: { sha: HEAD }, number: 12 }])
    );
  });
  const pulls = await transport.pullRequests();
  expect(pulls?.map((pull) => pull.number)).toEqual([12]);
  expect(urls).toHaveLength(3);
});

test.each([
  { context: "other" },
  { creator: { id: 999, type: "Bot" } },
  { creator: { id: producerId, type: "User" } },
  { url: `${root}/statuses/60518342951` },
  { url: `${root}/statuses/${"c".repeat(40)}` },
  { description: "changed" },
  { state: "success" },
])(
  "unqualified or mismatching POST confirmation is ambiguous",
  async (changes) => {
    const transport = create(() =>
      Promise.resolve(Response.json(responseStatus(changes), { status: 201 }))
    );
    await expect(transport.write(write)).rejects.toThrow(
      "github-status-unavailable"
    );
  }
);

test.each([301, 401, 403, 429, 500])(
  "sanitizes failing service responses %s",
  async (status) => {
    const transport = create(() =>
      Promise.resolve(new Response(token, { status }))
    );
    await expect(transport.latest()).rejects.toThrow(
      "github-status-unavailable"
    );
  }
);

test("bounds bytes, pagination, malformed data and underlying error messages", async () => {
  for (const fetch of [
    () => Promise.resolve(new Response("x".repeat(16_385))),
    () =>
      Promise.resolve(
        Response.json([], { headers: { link: '<ignored>; rel="next"' } })
      ),
    () => Promise.resolve(new Response("not json")),
    () => Promise.resolve(Response.json({})),
    () => Promise.reject(new Error(token)),
  ]) {
    // oxlint-disable-next-line no-await-in-loop -- Each independent failure is asserted without concurrent request noise.
    await expect(create(fetch).latest()).rejects.toThrow(
      "github-status-unavailable"
    );
  }
});

test("hard deadline bounds fetch and body readers that ignore cancellation", async () => {
  const hungFetch = create(() => Promise.withResolvers<Response>().promise, {
    timeoutMs: 10,
  });
  await expect(hungFetch.latest()).rejects.toThrow(GitHubCommitStatusError);
  const hungBody = create(
    () => Promise.resolve(new Response(new ReadableStream({ start() {} }))),
    { timeoutMs: 10 }
  );
  await expect(hungBody.latest()).rejects.toThrow(GitHubCommitStatusError);
});

test("refuses credentials in writes and readback values", async () => {
  let calls = 0;
  const transport = create(() => {
    calls += 1;
    return Promise.resolve(
      Response.json([responseStatus({ description: token })])
    );
  });
  await expect(
    transport.write({ ...write, description: token })
  ).rejects.toThrow(GitHubCommitStatusError);
  expect(calls).toBe(0);
  await expect(transport.latest()).rejects.toThrow("github-status-unavailable");
});

test.each([
  { repository: "../other" },
  { head: "short" },
  { context: "bad\n" },
  { token: "bad\n" },
  { producerId: 0 },
  { maxPages: 0 },
  { maxResponseBytes: 1_048_577 },
  { timeoutMs: 60_001 },
])("invalid options fail before I/O", (options) => {
  expect(() =>
    create(() => {
      throw new Error("must not call");
    }, options)
  ).toThrow(GitHubCommitStatusError);
});

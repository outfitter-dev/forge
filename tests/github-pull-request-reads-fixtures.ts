import { GitHubReadError } from "../src/index.ts";
import type {
  GitHubPullRequestReadsOptions,
  PullRequestReads,
} from "../src/index.ts";
import { at, REPOSITORY } from "./evidence-fixtures.ts";

export type Fetch = GitHubPullRequestReadsOptions["fetch"];

/** One request as the fake `fetch` received it. */
export interface Recorded {
  body: string | null;
  cache: string | undefined;
  headers: Headers;
  method: string | undefined;
  redirect: string | undefined;
  signal: AbortSignal | null | undefined;
  url: string;
}

export type Reply = (request: Recorded) => Response | Promise<Response>;

export const API = "https://api.github.com";
export const PULL = `${API}/repos/example/project/pulls/12`;
export const GRAPHQL = `${API}/graphql`;
export const reviewsPage = (page: number) =>
  `${PULL}/reviews?per_page=100&page=${page}`;
export const timelinePage = (page: number) =>
  `${API}/repos/example/project/issues/12/timeline?per_page=100&page=${page}`;

/** Shaped like a credential, so a leak is easy to see. */
export const TOKEN = "ghp_0123456789abcdefghijklmnopqrstuvwxyz";
export const BODY_MARKER = "BODY-MARKER-7f3a";
export const HEADER_MARKER = "HEADER-MARKER-2c9e";
export const UNDERLYING = "UNDERLYING-MARKER-51bd";
/** Years from any clock this test could run under. */
export const SERVED = "Tue, 03 Mar 2020 04:05:06 GMT";
export const SERVED_AT = "2020-03-03T04:05:06Z";

export const record = (url: string, init: RequestInit): Recorded => ({
  body: typeof init.body === "string" ? init.body : null,
  cache: init.cache,
  headers: new Headers(init.headers),
  method: init.method,
  redirect: init.redirect,
  signal: init.signal,
  url,
});

/**
 * A `fetch` that records every request and answers the nth one with the nth
 * reply. A request past the script rejects, so it fails the read that made it.
 */
export const fake = (...replies: Reply[]) => {
  const requests: Recorded[] = [];
  const fetch: Fetch = async (url, init) => {
    const request = record(url, init);
    requests.push(request);
    return await at(replies, requests.length - 1)(request);
  };
  return { fetch, requests };
};

/** A `fetch` that answers every request with the same reply. */
export const always =
  (reply: Reply): Fetch =>
  async (url, init) =>
    await reply(record(url, init));

export const json =
  (body: unknown, headers: Record<string, string> = {}, status = 200): Reply =>
  () =>
    Response.json(body, { headers: { Date: SERVED, ...headers }, status });

export const raw =
  (body: string, headers: Record<string, string> = {}, status = 200): Reply =>
  () =>
    new Response(body, { headers: { Date: SERVED, ...headers }, status });

export const nextLink = (url: string) => ({ Link: `<${url}>; rel="next"` });

export const options = (
  fetch: Fetch,
  overrides: Partial<GitHubPullRequestReadsOptions> = {}
): GitHubPullRequestReadsOptions => ({
  fetch,
  maxPages: 5,
  pullRequest: 12,
  repository: REPOSITORY,
  timeoutMs: 60_000,
  token: TOKEN,
  ...overrides,
});

export const urls = (requests: Recorded[]) =>
  requests.map((request) => request.url);

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The GraphQL request body: its query text and its variables. */
export const graphql = (request: Recorded) => {
  const body: unknown = JSON.parse(request.body ?? "null");
  const { query, variables } = isRecord(body) ? body : {};
  if (!isRecord(body) || typeof query !== "string" || !isRecord(variables)) {
    throw new Error("not a GraphQL request body");
  }
  return { keys: Object.keys(body), query, variables };
};

export const failure = async (work: () => Promise<unknown>) => {
  try {
    await work();
  } catch (error) {
    if (error instanceof GitHubReadError) {
      return error;
    }
    throw error;
  }
  throw new Error("the read did not fail");
};

export const READS = [
  ["pullRequest", (reads: PullRequestReads) => reads.pullRequest()],
  ["timeline", (reads: PullRequestReads) => reads.timeline()],
  ["reviews", (reads: PullRequestReads) => reads.reviews()],
  ["reviewThreads", (reads: PullRequestReads) => reads.reviewThreads(null)],
] as const;

import { isRecord } from "../github-response.ts";
import { isCommitSha } from "./check-run.ts";
import { graphQLErrorDiagnostics } from "./graphql-errors.ts";
import { nextRestPage, readMainQueuePolicy } from "./queue-rules.ts";
import type { MainQueuePolicy } from "./queue-rules.ts";
import { readableStatus } from "./status.ts";

const API = "https://api.github.com";
const USER_AGENT = "forge-gate";
const encoder = new TextEncoder();

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

const base64url = (data: ArrayBuffer | string): string => {
  const bytes =
    typeof data === "string" ? encoder.encode(data) : new Uint8Array(data);
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCodePoint(byte);
  }
  return btoa(binary)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/[=]+$/u, "");
};

/**
 * Signs a ten-minute App JWT (RS256). `key` is the non-extractable key from
 * the Worker's `secret_key` binding, so the PEM never reaches Worker memory.
 * `issuer` is the App's client ID, which GitHub accepts in place of its ID.
 */
export const appJwt = async (
  key: CryptoKey,
  issuer: string,
  now: number
): Promise<string> => {
  const iat = Math.floor(now / 1000) - 60;
  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = base64url(
    JSON.stringify({ exp: iat + 600, iat, iss: issuer })
  );
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key,
    encoder.encode(`${header}.${payload}`)
  );
  return `${header}.${payload}.${base64url(signature)}`;
};

export class GitHubAppError extends Error {
  readonly step: string;

  constructor(step: string, status: number) {
    super(`GitHub ${step} failed with ${status}`);
    this.name = "GitHubAppError";
    this.step = step;
  }
}

const request = (
  fetcher: Fetch,
  path: string,
  token: string,
  init: RequestInit = {}
) =>
  fetcher(`${API}${path}`, {
    ...init,
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      "user-agent": USER_AGENT,
      "x-github-api-version": "2022-11-28",
    },
  });

/**
 * Mints a one-hour installation token narrowed to one repository and the
 * permissions the gate uses. The App may hold more; this token never does.
 */
export const installationToken = async (
  fetcher: Fetch,
  jwt: string,
  repository: string
): Promise<string> => {
  const installation = await request(
    fetcher,
    `/repos/${repository}/installation`,
    jwt
  );
  const found: unknown = installation.ok ? await installation.json() : null;
  if (!isRecord(found) || typeof found.id !== "number") {
    throw new GitHubAppError("installation lookup", installation.status);
  }
  const [, name] = repository.split("/");
  const minted = await request(
    fetcher,
    `/app/installations/${found.id}/access_tokens`,
    jwt,
    {
      body: JSON.stringify({
        permissions: {
          checks: "write",
          contents: "read",
          metadata: "read",
          pull_requests: "read",
          statuses: "read",
        },
        repositories: [name],
      }),
      method: "POST",
    }
  );
  const body: unknown = minted.ok ? await minted.json() : null;
  if (!isRecord(body) || typeof body.token !== "string") {
    throw new GitHubAppError("installation token", minted.status);
  }
  return body.token;
};

const readJson = async (
  fetcher: Fetch,
  token: string,
  path: string,
  step: string
): Promise<unknown> => {
  const response = await request(fetcher, path, token);
  if (!response.ok) {
    throw new GitHubAppError(step, response.status);
  }
  return await response.json();
};

export interface MergeQueueRead {
  repository: unknown;
  policy: MainQueuePolicy;
  waitingEntries: number;
}

const queueResponse = async (
  response: Response,
  step: string
): Promise<unknown> => {
  try {
    return await response.json();
  } catch {
    throw new GitHubAppError(step, response.status);
  }
};

/** Reads entries independently of the Metadata-readable effective branch rules. */
export const readMergeQueue = async (
  fetcher: Fetch,
  token: string,
  repository: string
): Promise<MergeQueueRead> => {
  const [owner, name] = repository.split("/");
  const response = await request(fetcher, "/graphql", token, {
    body: JSON.stringify({
      query: `query ForgeMergeQueue($owner:String!,$name:String!){repository(owner:$owner,name:$name){ref(qualifiedName:"refs/heads/main"){target{oid}} mergeQueue(branch:"main"){entries(first:100){pageInfo{hasNextPage} nodes{id position state headCommit{oid} baseCommit{oid} pullRequest{number state isDraft headRefOid headRefName baseRefName reviewDecision headRepository{nameWithOwner} labels(first:100){pageInfo{hasNextPage} nodes{name}} reviewThreads(first:100){pageInfo{hasNextPage} nodes{isResolved}}}}}}}}`,
      variables: { name, owner },
    }),
    method: "POST",
  });
  const body: unknown = response.ok
    ? await queueResponse(response, "merge queue response")
    : null;
  if (!isRecord(body) || body.errors !== undefined || !isRecord(body.data)) {
    const error = new GitHubAppError("merge queue read", response.status);
    const diagnostics = graphQLErrorDiagnostics(
      isRecord(body) ? body.errors : undefined
    );
    if (diagnostics.length > 0) {
      error.message += `; GraphQL ${JSON.stringify(diagnostics)}`;
    }
    throw error;
  }
  const repositoryData = body.data.repository;
  if (!isRecord(repositoryData) || !("mergeQueue" in repositoryData)) {
    throw new GitHubAppError("merge queue classification", response.status);
  }
  const policy = await readMainQueuePolicy(async (page) => {
    const rules = await request(
      fetcher,
      `/repos/${repository}/rules/branches/main?per_page=100&page=${page}`,
      token,
      // Workers at the production compatibility date do not support "error".
      // Inspect the first response so credentials never follow a redirect.
      { redirect: "manual" }
    );
    if (rules.status !== 200 || rules.redirected) {
      throw new GitHubAppError("main branch rules read", rules.status);
    }
    return {
      body: await queueResponse(rules, "main branch rules response"),
      link: rules.headers.get("link"),
    };
  });
  if ((repositoryData.mergeQueue === null) !== (policy.kind === "disabled")) {
    throw new GitHubAppError(
      "main branch queue state disagrees",
      response.status
    );
  }
  let waitingEntries = 0;
  if (repositoryData.mergeQueue !== null) {
    const queue = repositoryData.mergeQueue;
    const entries = isRecord(queue) ? queue.entries : null;
    if (
      !isRecord(entries) ||
      !isRecord(entries.pageInfo) ||
      entries.pageInfo.hasNextPage !== false ||
      !Array.isArray(entries.nodes) ||
      !entries.nodes.every(
        (entry) =>
          isRecord(entry) &&
          (entry.headCommit === null ||
            (isRecord(entry.headCommit) && isCommitSha(entry.headCommit.oid)))
      )
    ) {
      throw new GitHubAppError("merge queue classification", response.status);
    }
    waitingEntries = entries.nodes.filter(
      (entry) => isRecord(entry) && entry.headCommit === null
    ).length;
  }
  return { policy, repository: repositoryData, waitingEntries };
};

export const PULL_REQUEST_REVIEW_STATE_CHANGED_STEP =
  "pull request review state changed";

export interface PullRequestReviewState {
  unresolved: boolean;
}

const VALID_REVIEW_DECISIONS = new Set([
  "APPROVED",
  "CHANGES_REQUESTED",
  "REVIEW_REQUIRED",
]);

const isValidReviewDecision = (value: unknown): boolean =>
  value === null ||
  (typeof value === "string" && VALID_REVIEW_DECISIONS.has(value));

const PR_REVIEWS_QUERY = `query ForgePullRequestReviews($owner:String!,$name:String!,$number:Int!,$after:String){repository(owner:$owner,name:$name){pullRequest(number:$number){number state headRefOid reviewDecision reviewThreads(first:100,after:$after){pageInfo{hasNextPage endCursor} nodes{isResolved}}}}}`;

const parseReviewThreadsConnection = (
  threads: unknown,
  status: number
): { endCursor: string | null; hasNextPage: boolean; unresolved: boolean } => {
  const pageInfo = isRecord(threads) ? threads.pageInfo : null;
  const nodes = isRecord(threads) ? threads.nodes : null;
  if (
    !isRecord(pageInfo) ||
    typeof pageInfo.hasNextPage !== "boolean" ||
    !Array.isArray(nodes) ||
    !nodes.every(
      (node) => isRecord(node) && typeof node.isResolved === "boolean"
    )
  ) {
    throw new GitHubAppError("pull request review threads malformed", status);
  }
  const endCursor =
    typeof pageInfo.endCursor === "string" && pageInfo.endCursor.length > 0
      ? pageInfo.endCursor
      : null;
  if (pageInfo.hasNextPage && endCursor === null) {
    throw new GitHubAppError("pull request review threads malformed", status);
  }
  return {
    endCursor,
    hasNextPage: pageInfo.hasNextPage,
    unresolved: nodes.some(
      (node) => isRecord(node) && node.isResolved !== true
    ),
  };
};

const parseReviewThreadsPage = (
  body: unknown,
  status: number,
  expectedNumber: number,
  expectedSha: string
): { endCursor: string | null; hasNextPage: boolean; unresolved: boolean } => {
  if (!isRecord(body) || body.errors !== undefined || !isRecord(body.data)) {
    const error = new GitHubAppError("pull request review read", status);
    const diagnostics = graphQLErrorDiagnostics(
      isRecord(body) ? body.errors : undefined
    );
    if (diagnostics.length > 0) {
      error.message += `; GraphQL ${JSON.stringify(diagnostics)}`;
    }
    throw error;
  }
  const { repository } = body.data;
  const pull = isRecord(repository) ? repository.pullRequest : null;
  if (
    !isRecord(pull) ||
    pull.number !== expectedNumber ||
    typeof pull.state !== "string" ||
    !isCommitSha(pull.headRefOid)
  ) {
    throw new GitHubAppError("pull request review subject malformed", status);
  }
  if (pull.state !== "OPEN" || pull.headRefOid !== expectedSha) {
    throw new GitHubAppError(PULL_REQUEST_REVIEW_STATE_CHANGED_STEP, status);
  }
  if (!isValidReviewDecision(pull.reviewDecision)) {
    throw new GitHubAppError("pull request review decision malformed", status);
  }
  const parsed = parseReviewThreadsConnection(pull.reviewThreads, status);
  return {
    ...parsed,
    unresolved:
      pull.reviewDecision === "CHANGES_REQUESTED" || parsed.unresolved,
  };
};

/** Reads complete review-thread and decision state for an ordinary open PR head. */
export const readPullRequestReviewState = async (
  fetcher: Fetch,
  token: string,
  repository: string,
  number: number,
  expectedSha: string
): Promise<PullRequestReviewState> => {
  const [owner, name] = repository.split("/");
  const seenCursors = new Set<string>();
  let cursor: string | null = null;
  for (let page = 1; page <= 10; page += 1) {
    // oxlint-disable-next-line no-await-in-loop -- Each page supplies the cursor for the next.
    const response = await request(fetcher, "/graphql", token, {
      body: JSON.stringify({
        query: PR_REVIEWS_QUERY,
        variables: { after: cursor, name, number, owner },
      }),
      method: "POST",
    });
    const body: unknown = response.ok
      ? // oxlint-disable-next-line no-await-in-loop -- Bound to the response read above.
        await queueResponse(response, "pull request review response")
      : null;
    const parsed = parseReviewThreadsPage(
      body,
      response.status,
      number,
      expectedSha
    );
    if (parsed.unresolved) {
      return { unresolved: true };
    }
    if (!parsed.hasNextPage) {
      return { unresolved: false };
    }
    if (parsed.endCursor === null || seenCursors.has(parsed.endCursor)) {
      throw new GitHubAppError(
        "pull request review threads pagination stalled",
        response.status
      );
    }
    seenCursors.add(parsed.endCursor);
    cursor = parsed.endCursor;
  }
  throw new GitHubAppError(
    "pull request review threads pagination exceeded",
    200
  );
};

/** Reads authoritative merge state for one repository-scoped pull request. */
export const readPullRequest = (
  fetcher: Fetch,
  token: string,
  repository: string,
  number: number
): Promise<unknown> =>
  readJson(
    fetcher,
    token,
    `/repos/${repository}/pulls/${number}`,
    "pull request read"
  );

/** A REST list read page by page, and whether its end was proven. */
export interface ListRead {
  items: unknown[];
  /** False when the list may hold more than was read. It then proves nothing absent. */
  complete: boolean;
}

const MAX_LIST_PAGES = 10;

/**
 * Reads a 100-per-page REST list to its end, within a fixed number of
 * requests. A failed request throws, so the caller can retry. A list that is
 * longer than the bound, malformed, holds an entry that is not `readable`,
 * or whose paging cannot be followed is returned as incomplete, so the
 * caller can block on it instead of waiting.
 */
const readList = async (
  fetcher: Fetch,
  token: string,
  path: string,
  step: string,
  readable: (item: unknown) => boolean
): Promise<ListRead> => {
  const items: unknown[] = [];
  for (let page = 1; page <= MAX_LIST_PAGES; page += 1) {
    // oxlint-disable-next-line no-await-in-loop -- Each page proves whether another read is required.
    const response = await request(
      fetcher,
      `${path}?per_page=100${page === 1 ? "" : `&page=${page}`}`,
      token
    );
    if (!response.ok) {
      throw new GitHubAppError(step, response.status);
    }
    // oxlint-disable-next-line no-await-in-loop -- Bound to the response read above.
    const body: unknown = await response.json();
    if (!Array.isArray(body) || body.length > 100) {
      return { complete: false, items };
    }
    items.push(...Array.from(body, (item: unknown) => item));
    if (!body.every(readable)) {
      return { complete: false, items };
    }
    try {
      if (
        !nextRestPage(response.headers.get("link"), page, body.length, step)
      ) {
        return { complete: true, items };
      }
    } catch {
      return { complete: false, items };
    }
  }
  return { complete: false, items };
};

/**
 * Whether a commit pull-request list entry can be classified as an open
 * same-repository head. A discarded malformed entry could hide a hold, draft
 * or blocking head. A label that is not an object with a name is not a hold
 * label and leaves the entry readable, as `headPullRequests` reads it.
 */
const readableCommitPull = (value: unknown): boolean => {
  if (
    !isRecord(value) ||
    typeof value.state !== "string" ||
    typeof value.number !== "number" ||
    typeof value.draft !== "boolean" ||
    !Array.isArray(value.labels) ||
    !isRecord(value.head) ||
    typeof value.head.sha !== "string"
  ) {
    return false;
  }
  const { repo } = value.head;
  return (
    repo === null || (isRecord(repo) && typeof repo.full_name === "string")
  );
};

/** Lists the pull requests GitHub associates with a commit. */
export const readCommitPullRequests = (
  fetcher: Fetch,
  token: string,
  repository: string,
  sha: string
): Promise<ListRead> =>
  readList(
    fetcher,
    token,
    `/repos/${repository}/commits/${sha}/pulls`,
    "commit pull requests read",
    readableCommitPull
  );

/** Reads all of a commit's statuses, newest first, as GitHub returns them. */
export const readCommitStatuses = (
  fetcher: Fetch,
  token: string,
  repository: string,
  sha: string
): Promise<ListRead> =>
  readList(
    fetcher,
    token,
    `/repos/${repository}/commits/${sha}/statuses`,
    "commit statuses read",
    readableStatus
  );

export const createCheckRun = async (
  fetcher: Fetch,
  token: string,
  repository: string,
  checkRun: Record<string, unknown>
): Promise<number> => {
  const response = await request(
    fetcher,
    `/repos/${repository}/check-runs`,
    token,
    {
      body: JSON.stringify(checkRun),
      method: "POST",
    }
  );
  const body: unknown = response.ok ? await response.json() : null;
  if (!isRecord(body) || typeof body.id !== "number") {
    throw new GitHubAppError("check run create", response.status);
  }
  return body.id;
};

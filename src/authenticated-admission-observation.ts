import type {
  AdmissionRehearsalInput,
  RehearsalReview,
} from "./admission-rehearsal-types.ts";
import { digest } from "./check-config.ts";
import { isRecord } from "./github-response.ts";
import { publicAdmissionObservation } from "./public-admission-observation.ts";

export type AdmissionFetch = (
  url: string,
  init: RequestInit
) => Promise<Response>;

/** Fixed-host authenticated transport. Credentials never follow redirects. */
export const admissionGitHubRequest = (
  token: string,
  fetcher: AdmissionFetch
): AdmissionFetch => {
  if (token.trim().length === 0) {
    throw new Error("admission-token-unavailable");
  }
  return async (url, init) => {
    let target: URL;
    try {
      target = new URL(url);
    } catch {
      throw new Error("admission-request-out-of-scope");
    }
    if (
      target.origin !== "https://api.github.com" ||
      target.username ||
      target.password ||
      target.hash ||
      (target.pathname !== "/graphql" &&
        !target.pathname.startsWith("/repos/outfitter-dev/forge/"))
    ) {
      throw new Error("admission-request-out-of-scope");
    }
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${token}`);
    headers.set("accept", "application/vnd.github+json");
    headers.set("user-agent", "forge-admission-controller");
    headers.set("x-github-api-version", "2022-11-28");
    let response: Response;
    try {
      response = await fetcher(url, {
        ...init,
        headers,
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new Error("admission-request-failed");
    }
    if (response.redirected || !response.ok) {
      throw new Error(`admission-request-rejected-${response.status}`);
    }
    return response;
  };
};

export const admissionJson = async (response: Response): Promise<unknown> => {
  try {
    const body: unknown = await response.json();
    if (isRecord(body) && body.errors !== undefined) {
      throw new Error("GraphQL errors");
    }
    return body;
  } catch {
    throw new Error("admission-response-unreadable");
  }
};

const threadCapture = async (pullRequest: number, request: AdmissionFetch) => {
  const response = await request("https://api.github.com/graphql", {
    body: JSON.stringify({
      query: `query ForgeAdmissionThreads($number:Int!){repository(owner:"outfitter-dev",name:"forge"){nameWithOwner pullRequest(number:$number){number headRefOid baseRefOid reviewDecision reviewThreads(first:100){pageInfo{hasNextPage endCursor} nodes{id isResolved comments(first:1){nodes{author{__typename login ... on User{databaseId} ... on Bot{databaseId}}}}}}}}}`,
      variables: { number: pullRequest },
    }),
    method: "POST",
  });
  const observedAt = Date.parse(response.headers.get("date") ?? "");
  if (!Number.isFinite(observedAt)) {
    throw new TypeError("admission-date-unavailable");
  }
  const body = await admissionJson(response);
  return {
    access: "brokered-read-with-writer-grants" as const,
    body,
    observedAt: new Date(observedAt).toISOString(),
    reference: `github-authenticated-threads:${digest(JSON.stringify(body))}`,
  };
};

/** Authenticates live reads; the trusted caller separately authenticates review records. */
export const collectAuthenticatedAdmission = async (
  pullRequest: number,
  request: AdmissionFetch,
  readReview: () => Promise<RehearsalReview | null>
): Promise<AdmissionRehearsalInput> => {
  if (!Number.isSafeInteger(pullRequest) || pullRequest < 1) {
    throw new Error("subject-invalid");
  }
  const firstThreads = await threadCapture(pullRequest, request);
  const before = await publicAdmissionObservation(pullRequest, request);
  before.review = await readReview();
  before.threads = firstThreads;
  const after = await publicAdmissionObservation(pullRequest, request);
  after.review = await readReview();
  after.threads = await threadCapture(pullRequest, request);
  for (const observation of [before, after]) {
    observation.source = {
      access: "brokered-read-with-writer-grants",
      reference: observation.source.reference.replace(
        "github-public-get:",
        "github-authenticated-get:"
      ),
    };
  }
  return {
    delivery: null,
    paused: false,
    progress: "none",
    schemaVersion: 1,
    subjects: [{ after, before, pullRequest }],
  };
};

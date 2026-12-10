import { describe, expect, test } from "bun:test";

import { evaluateCommit, handleRequest } from "../src/gate-service/gate.ts";
import type { GateDeps, GateEnv } from "../src/gate-service/gate.ts";

const HEAD = "a".repeat(40);
const OTHER = "b".repeat(40);
const BOT = 157_537_426;
const CONTEXT = "buildkite/forge-check";
const NOW = Date.parse("2026-12-10T16:00:05.000Z");
const POSTED = "2026-12-10T16:00:02Z";
const BUILD_URL = "https://buildkite.com/outfitter/forge-check/builds/95";
const encoder = new TextEncoder();

interface ReviewPageFixture {
  headRefOid?: string;
  reviewDecision?: string | null;
  state?: string;
  threads: { isResolved: boolean }[];
  hasNextPage?: boolean;
  endCursor?: string | null;
}

type ReviewPageResolver = (
  number: number,
  after: string | null
) => ReviewPageFixture | "error" | "graphql-error";

const reviewGraphqlResponse = (
  init: RequestInit | undefined,
  reviewPages: ReviewPageResolver | undefined
): Response => {
  const payload = JSON.parse(String(init?.body ?? "{}")) as {
    query?: string;
    variables?: { number?: number; after?: string | null };
  };
  if (!payload.query?.includes("ForgePullRequestReviews")) {
    return Response.json({ data: { repository: { mergeQueue: null } } });
  }
  const number = payload.variables?.number ?? 12;
  const after = payload.variables?.after ?? null;
  const page = reviewPages?.(number, after) ?? { threads: [] };
  if (page === "error") {
    return new Response("unavailable", { status: 503 });
  }
  if (page === "graphql-error") {
    return Response.json({
      errors: [
        {
          message: "forbidden",
          path: ["repository", "pullRequest"],
          type: "FORBIDDEN",
        },
      ],
    });
  }
  return Response.json({
    data: {
      repository: {
        pullRequest: {
          headRefOid: page.headRefOid ?? HEAD,
          number,
          reviewDecision: page.reviewDecision ?? null,
          reviewThreads: {
            nodes: page.threads,
            pageInfo: {
              endCursor: page.endCursor ?? null,
              hasNextPage: page.hasNextPage ?? false,
            },
          },
          state: page.state ?? "OPEN",
        },
      },
    },
  });
};

const sign = async (body: string, secret = "gh-secret"): Promise<string> => {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { hash: "SHA-256", name: "HMAC" },
    false,
    ["sign"]
  );
  const mac = await crypto.subtle.sign("HMAC", key, encoder.encode(body));
  return `sha256=${[...new Uint8Array(mac)].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
};

const webhook = async (
  event: string,
  payload: Record<string, unknown>
): Promise<Request> => {
  const body = JSON.stringify({
    repository: { full_name: "outfitter-dev/forge" },
    ...payload,
  });
  return new Request("https://forge.example/webhooks/github", {
    body,
    headers: {
      "x-github-event": event,
      "x-hub-signature-256": await sign(body),
    },
    method: "POST",
  });
};

const createFixture = async (options: {
  statusState?: string;
  reviewPages?: ReviewPageResolver;
  pulls?: {
    number: number;
    draft?: boolean;
    labels?: { name: string }[];
  }[];
}) => {
  const { privateKey } = await crypto.subtle.generateKey(
    {
      hash: "SHA-256",
      modulusLength: 2048,
      name: "RSASSA-PKCS1-v1_5",
      publicExponent: new Uint8Array([1, 0, 1]),
    },
    false,
    ["sign", "verify"]
  );
  const posted: Record<string, unknown>[] = [];
  const pending: Promise<unknown>[] = [];
  const env: GateEnv = {
    BUILDKITE_STATUS_CONTEXT: CONTEXT,
    BUILDKITE_STATUS_CREATOR_ID: String(BOT),
    FORGE_HOLD_LABEL: "forge:hold",
    FORGE_REPOSITORY: "outfitter-dev/forge",
    GITHUB_APP_CLIENT_ID: "Iv1.fixture",
    GITHUB_APP_PRIVATE_KEY: privateKey,
    GITHUB_ORGANIZATION: "outfitter-dev",
    GITHUB_WEBHOOK_SECRET: "gh-secret",
    PUBLIC_URL: "https://forge.example",
  };
  const repo = "https://api.github.com/repos/outfitter-dev/forge";
  // oxlint-disable-next-line require-await -- Match async fetch signature.
  const fetcher = async (
    input: string,
    init?: RequestInit
  ): Promise<Response> => {
    if (input === `${repo}/installation`) {
      return Response.json({ id: 99 });
    }
    if (input === "https://api.github.com/app/installations/99/access_tokens") {
      return Response.json({ token: "ghs_fixture" }, { status: 201 });
    }
    if (input === `${repo}/rules/branches/main?per_page=100&page=1`) {
      return Response.json([]);
    }
    if (input === "https://api.github.com/graphql") {
      return reviewGraphqlResponse(init, options.reviewPages);
    }
    if (input === `${repo}/commits/${HEAD}/statuses?per_page=100`) {
      return Response.json([
        {
          context: CONTEXT,
          created_at: POSTED,
          creator: { id: BOT, login: "buildkite[bot]" },
          description: "Build #95",
          state: options.statusState ?? "success",
          target_url: BUILD_URL,
        },
      ]);
    }
    if (input === `${repo}/commits/${HEAD}/pulls?per_page=100`) {
      const pulls = options.pulls ?? [{ number: 12 }];
      return Response.json(
        pulls.map((pr) => ({
          draft: pr.draft ?? false,
          head: { repo: { full_name: "outfitter-dev/forge" }, sha: HEAD },
          labels: pr.labels ?? [],
          number: pr.number,
          state: "open",
        }))
      );
    }
    if (input === `${repo}/check-runs` && init?.method === "POST") {
      posted.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      return Response.json({ id: posted.length }, { status: 201 });
    }
    return new Response("unexpected", { status: 500 });
  };
  const deps: GateDeps = {
    env,
    fetch: fetcher,
    log: () => {},
    now: () => NOW,
    sleep: () => Promise.resolve(),
    waitUntil: (work) => {
      pending.push(work);
    },
  };
  return { deps, pending, posted };
};

describe("ordinary pull request review enforcement", () => {
  test("fails the gate when an ordinary PR has an unresolved review thread", async () => {
    const { deps, posted } = await createFixture({
      reviewPages: () => ({
        threads: [{ isResolved: true }, { isResolved: false }],
      }),
    });
    const result = await evaluateCommit(deps, HEAD);
    expect(result).toMatchObject({ outcome: "reported" });
    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatchObject({
      conclusion: "failure",
      output: {
        title: "Blocked: the pull request has unresolved review findings",
      },
    });
    expect(
      String((posted[0]?.output as { summary?: string })?.summary)
    ).toContain(
      "Resolve every review thread and address requested changes to pass."
    );
  });

  test("fails the gate when an ordinary PR has CHANGES_REQUESTED even with zero threads", async () => {
    const { deps, posted } = await createFixture({
      reviewPages: () => ({
        reviewDecision: "CHANGES_REQUESTED",
        threads: [],
      }),
    });
    await evaluateCommit(deps, HEAD);
    expect(posted[0]).toMatchObject({
      conclusion: "failure",
      output: {
        title: "Blocked: the pull request has unresolved review findings",
      },
    });
  });

  test("passes when every review thread is resolved and no changes are requested", async () => {
    const { deps, posted } = await createFixture({
      reviewPages: () => ({
        reviewDecision: "APPROVED",
        threads: [{ isResolved: true }, { isResolved: true }],
      }),
    });
    await evaluateCommit(deps, HEAD);
    expect(posted[0]).toMatchObject({
      conclusion: "success",
      output: { title: "Passed: the checks passed" },
    });
  });

  test("paginates review threads completely and catches unresolved threads on later pages", async () => {
    const { deps, posted } = await createFixture({
      reviewPages: (_number, after) =>
        after === null
          ? {
              endCursor: "cursor-1",
              hasNextPage: true,
              threads: [{ isResolved: true }],
            }
          : {
              endCursor: null,
              hasNextPage: false,
              threads: [{ isResolved: false }],
            },
    });
    await evaluateCommit(deps, HEAD);
    expect(posted[0]).toMatchObject({
      conclusion: "failure",
      output: {
        title: "Blocked: the pull request has unresolved review findings",
      },
    });
  });

  test("fails closed when the GraphQL headRefOid disagrees with the evaluated SHA", async () => {
    const { deps, posted } = await createFixture({
      reviewPages: () => ({ headRefOid: OTHER, threads: [] }),
    });
    await expect(evaluateCommit(deps, HEAD)).rejects.toThrow(
      "pull request review state changed"
    );
    expect(posted).toHaveLength(0);
  });

  test("fails closed on review-read outage when checks pass, but still revokes when checks fail", async () => {
    const passing = await createFixture({
      reviewPages: () => "graphql-error",
      statusState: "success",
    });
    await expect(evaluateCommit(passing.deps, HEAD)).rejects.toThrow(
      "pull request review read"
    );
    expect(passing.posted).toHaveLength(0);

    const failing = await createFixture({
      reviewPages: () => "error",
      statusState: "failure",
    });
    await evaluateCommit(failing.deps, HEAD);
    expect(failing.posted[0]).toMatchObject({
      conclusion: "failure",
      output: { title: "Blocked: the checks failed" },
    });
  });

  test("pull_request_review and pull_request_review_thread webhooks flip the gate on the same head", async () => {
    let unresolved = true;
    const { deps, pending, posted } = await createFixture({
      reviewPages: () => ({
        threads: [{ isResolved: !unresolved }],
      }),
    });

    const opened = await handleRequest(
      await webhook("pull_request_review", {
        action: "submitted",
        pull_request: { head: { sha: HEAD }, number: 12 },
      }),
      deps
    );
    expect(opened.status).toBe(202);
    await Promise.all(pending.splice(0));
    expect(posted.at(-1)).toMatchObject({
      conclusion: "failure",
      output: {
        title: "Blocked: the pull request has unresolved review findings",
      },
    });

    unresolved = false;
    const resolved = await handleRequest(
      await webhook("pull_request_review_thread", {
        action: "resolved",
        pull_request: { head: { sha: HEAD }, number: 12 },
      }),
      deps
    );
    expect(resolved.status).toBe(202);
    await Promise.all(pending.splice(0));
    expect(posted.at(-1)).toMatchObject({
      conclusion: "success",
      output: { title: "Passed: the checks passed" },
    });
  });
});

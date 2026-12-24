import { describe, expect, test } from "bun:test";

import { GateCoordinator } from "../src/gate-service/coordinator.ts";
import type {
  CoordinatorState,
  CoordinatorStore,
} from "../src/gate-service/coordinator.ts";
import { evaluateCommit, handleRequest } from "../src/gate-service/gate.ts";
import type { GateDeps, GateEnv } from "../src/gate-service/gate.ts";
import { readPullRequestReviewState } from "../src/gate-service/github-app.ts";
import { gateAppManifest } from "../src/gate-service/manifest.ts";
import { textBody } from "./fetch-fixtures.ts";
import { jsonRecord, reviewQuery } from "./json-fixtures.ts";

const HEAD = "a".repeat(40);
const OTHER = "b".repeat(40);
const BOT = 157_537_426;
const CONTEXT = "buildkite/forge-check";
const NOW = Date.parse("2026-12-10T16:00:05.000Z");
const POSTED = "2026-12-10T16:00:02Z";
const BUILD_URL = "https://buildkite.com/outfitter/forge-check/builds/95";
const REPO = "outfitter-dev/forge";
const encoder = new TextEncoder();

interface ReviewPageFixture {
  headRefOid?: string;
  number?: number;
  reviewDecision?: unknown;
  state?: string;
  threads: { isResolved: boolean }[];
  hasNextPage?: boolean;
  endCursor?: string | null;
}

type ReviewPageResolver = (
  number: number,
  after: string | null
) => ReviewPageFixture | Response | "error" | "graphql-error";

const reviewGraphqlResponse = (
  init: RequestInit | undefined,
  reviewPages: ReviewPageResolver | undefined
): Response => {
  const payload = reviewQuery(textBody(init?.body ?? "{}"));
  if (payload === null) {
    return Response.json({ data: { repository: { mergeQueue: null } } });
  }
  const { number } = payload;
  const { after } = payload;
  const page = reviewPages?.(number, after) ?? { threads: [] };
  if (page instanceof Response) {
    return page;
  }
  if (page === "error") {
    return new Response("unavailable", { status: 503 });
  }
  if (page === "graphql-error") {
    return Response.json({
      errors: [
        {
          message: "secret upstream message must never leak",
          path: [
            "repository",
            "pullRequest",
            "reviewThreads",
            "pageInfo",
            "endCursor",
          ],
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
          number: page.number ?? number,
          reviewDecision:
            page.reviewDecision === undefined ? null : page.reviewDecision,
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
    repository: { full_name: REPO },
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
  pulls?:
    | {
        number: number;
        draft?: boolean;
        labels?: { name: string }[];
      }[]
    | (() => {
        number: number;
        draft?: boolean;
        labels?: { name: string }[];
      }[]);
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
  const logs: Record<string, unknown>[] = [];
  const env: GateEnv = {
    BUILDKITE_STATUS_CONTEXT: CONTEXT,
    BUILDKITE_STATUS_CREATOR_ID: String(BOT),
    FORGE_HOLD_LABEL: "forge:hold",
    FORGE_REPOSITORY: REPO,
    GITHUB_APP_CLIENT_ID: "Iv1.fixture",
    GITHUB_APP_PRIVATE_KEY: privateKey,
    GITHUB_ORGANIZATION: "outfitter-dev",
    GITHUB_WEBHOOK_SECRET: "gh-secret",
    PUBLIC_URL: "https://forge.example",
  };
  const repo = `https://api.github.com/repos/${REPO}`;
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
      const resolved =
        typeof options.pulls === "function"
          ? options.pulls()
          : (options.pulls ?? [{ number: 12 }]);
      return Response.json(
        resolved.map((pr) => ({
          draft: pr.draft ?? false,
          head: { repo: { full_name: REPO }, sha: HEAD },
          labels: pr.labels ?? [],
          number: pr.number,
          state: "open",
        }))
      );
    }
    if (input === `${repo}/check-runs` && init?.method === "POST") {
      posted.push(jsonRecord(textBody(init.body)));
      return Response.json({ id: posted.length }, { status: 201 });
    }
    return new Response("unexpected", { status: 500 });
  };
  const deps: GateDeps = {
    env,
    fetch: fetcher,
    log: (event) => {
      logs.push(event);
    },
    now: () => NOW,
    sleep: () => Promise.resolve(),
    waitUntil: (work) => {
      pending.push(work);
    },
  };
  return { deps, logs, pending, posted };
};

const memoryStore = (): CoordinatorStore & {
  getAlarm: () => number | null;
} => {
  let saved: CoordinatorState | undefined;
  let alarm: number | null = null;
  return {
    getAlarm: () => alarm,
    read: () => saved,
    save: (state, alarmAt) => {
      saved = structuredClone(state);
      alarm = alarmAt;
      return Promise.resolve();
    },
  };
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
    const output = posted[0]?.output;
    if (
      typeof output !== "object" ||
      output === null ||
      !("summary" in output)
    ) {
      throw new TypeError("Expected a posted summary");
    }
    expect(String(output.summary)).toContain(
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

  test("paginates review threads completely and short-circuits once unresolved is observed", async () => {
    const cursors: (string | null)[] = [];
    const { deps, posted } = await createFixture({
      reviewPages: (_number, after) => {
        cursors.push(after);
        return after === null
          ? {
              endCursor: "cursor-1",
              hasNextPage: true,
              threads: [{ isResolved: true }],
            }
          : {
              endCursor: "cursor-2",
              hasNextPage: true,
              threads: [{ isResolved: false }],
            };
      },
    });
    await evaluateCommit(deps, HEAD);
    expect(posted[0]).toMatchObject({
      conclusion: "failure",
      output: {
        title: "Blocked: the pull request has unresolved review findings",
      },
    });
    expect(cursors).toEqual([null, "cursor-1", null, "cursor-1"]);
  });

  test("blocks when any of multiple PRs sharing a head has unresolved findings even if another PR read fails", async () => {
    const { deps, posted } = await createFixture({
      pulls: [{ number: 12 }, { number: 13 }],
      reviewPages: (number) =>
        number === 12 ? { threads: [{ isResolved: false }] } : "error",
    });
    await evaluateCommit(deps, HEAD);
    expect(posted[0]).toMatchObject({
      conclusion: "failure",
      output: {
        title: "Blocked: the pull request has unresolved review findings",
      },
    });
  });

  test("post-write recheck corrects a stale pass when an unresolved thread lands mid-write", async () => {
    let calls = 0;
    const { deps, posted } = await createFixture({
      reviewPages: () => {
        calls += 1;
        return { threads: [{ isResolved: calls === 1 }] };
      },
    });
    const result = await evaluateCommit(deps, HEAD);
    expect(result).toMatchObject({ corrected: true, outcome: "reported" });
    expect(posted).toHaveLength(2);
    expect(posted[0]).toMatchObject({ conclusion: "success" });
    expect(posted[1]).toMatchObject({
      conclusion: "failure",
      output: {
        title: "Blocked: the pull request has unresolved review findings",
      },
    });
  });

  test("fails closed on head or open-state drift without posting", async () => {
    const moved = await createFixture({
      reviewPages: () => ({ headRefOid: OTHER, threads: [] }),
    });
    expect(evaluateCommit(moved.deps, HEAD)).rejects.toThrow(
      "pull request review state changed"
    );
    expect(moved.posted).toHaveLength(0);

    const closed = await createFixture({
      reviewPages: () => ({ state: "CLOSED", threads: [] }),
    });
    expect(evaluateCommit(closed.deps, HEAD)).rejects.toThrow(
      "pull request review state changed"
    );
    expect(closed.posted).toHaveLength(0);
  });

  test("revokes a prior passing check to pending during review outage and retries in coordinator until recovery", async () => {
    let mode: "clean" | "outage" | "unresolved" = "clean";
    const { deps, posted } = await createFixture({
      reviewPages: () => {
        if (mode === "outage") {
          return "error";
        }
        return { threads: [{ isResolved: mode === "clean" }] };
      },
    });
    const store = memoryStore();
    const coordinator = new GateCoordinator(store, deps);

    await coordinator.receive({
      options: {},
      sha: HEAD,
      source: "github:status.success",
    });
    await coordinator.drain();
    expect(posted.at(-1)).toMatchObject({ conclusion: "success" });

    mode = "outage";
    await coordinator.receive({
      options: { refreshPull: 12 },
      sha: HEAD,
      source: "github:pull_request_review.submitted",
    });
    await coordinator.drain();
    expect(posted.at(-1)).toMatchObject({
      output: {
        title: "Waiting: the pull request's review state could not be read",
      },
      status: "in_progress",
    });
    expect(posted.at(-1)).not.toHaveProperty("conclusion");
    expect(store.getAlarm()).not.toBeNull();
    // Retries keep reading, and the unchanged waiting check is not re-posted.
    const waitingChecks = posted.length;
    await coordinator.drain();
    await coordinator.drain();
    expect(posted).toHaveLength(waitingChecks);
    expect(store.read()?.work[HEAD]).toBeDefined();
    expect(store.getAlarm()).not.toBeNull();
    // A person asking for the check again still gets a fresh one.
    await coordinator.receive({
      options: {},
      sha: HEAD,
      source: "github:check_run.rerequested",
    });
    await coordinator.drain(HEAD);
    expect(posted).toHaveLength(waitingChecks + 1);
    expect(posted.at(-1)).toMatchObject({ status: "in_progress" });

    mode = "unresolved";
    await coordinator.drain();
    expect(posted.at(-1)).toMatchObject({
      conclusion: "failure",
      output: {
        title: "Blocked: the pull request has unresolved review findings",
      },
    });
  });

  test("clears pending coordinator work and alarm if a review-unavailable PR moves head or closes", async () => {
    let openOnHead = true;
    const { deps, logs, posted } = await createFixture({
      pulls: () => (openOnHead ? [{ number: 12 }] : []),
      reviewPages: () => "graphql-error",
    });
    const store = memoryStore();
    const coordinator = new GateCoordinator(store, deps);

    await coordinator.receive({
      options: {},
      sha: HEAD,
      source: "github:status.success",
    });
    await coordinator.drain();
    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatchObject({ status: "in_progress" });
    expect(store.getAlarm()).not.toBeNull();
    expect(
      logs.some(
        (entry) =>
          entry.event === "gate.review-unavailable" &&
          entry.repository === "outfitter-dev/forge" &&
          String(entry.error).includes("FORBIDDEN") &&
          !String(entry.error).includes("secret upstream message")
      )
    ).toBe(true);

    openOnHead = false;
    await coordinator.drain();
    expect(store.read()?.work).toEqual({});
    expect(store.getAlarm()).toBeNull();
  });

  test("still reports failing checks directly during a review-read outage", async () => {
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

  test("redacts upstream GraphQL error messages while preserving endCursor path diagnostics", async () => {
    const error = await readPullRequestReviewState(
      // oxlint-disable-next-line require-await -- Match async fetch signature.
      async () =>
        Response.json({
          errors: [
            {
              message: "secret upstream message must never leak",
              path: [
                "repository",
                "pullRequest",
                "reviewThreads",
                "pageInfo",
                "endCursor",
              ],
              type: "FORBIDDEN",
            },
          ],
        }),
      "token",
      REPO,
      12,
      HEAD
    ).catch((error_: unknown) => error_);
    expect(error).toBeInstanceOf(Error);
    const message = error instanceof Error ? error.message : "";
    expect(message).toContain("endCursor");
    expect(message).toContain("FORBIDDEN");
    expect(message).not.toContain("secret upstream message");
  });

  test.each([
    [
      "missing endCursor when hasNextPage is true",
      () => ({ endCursor: null, hasNextPage: true, threads: [] }),
    ],
    [
      "empty endCursor when hasNextPage is true",
      () => ({ endCursor: "", hasNextPage: true, threads: [] }),
    ],
    [
      "repeated endCursor",
      () => ({ endCursor: "same-cursor", hasNextPage: true, threads: [] }),
    ],
    [
      "pagination cap exceeded (>10 pages)",
      (_n: number, after: string | null) => ({
        endCursor: `c-${after === null ? 1 : Number(after.slice(2)) + 1}`,
        hasNextPage: true,
        threads: [{ isResolved: true }],
      }),
    ],
    [
      "invalid reviewDecision value",
      () => ({ reviewDecision: "UNKNOWN_VALUE", threads: [] }),
    ],
    [
      "missing reviewDecision field",
      () =>
        Response.json({
          data: {
            repository: {
              pullRequest: {
                headRefOid: HEAD,
                number: 12,
                reviewThreads: {
                  nodes: [],
                  pageInfo: { endCursor: null, hasNextPage: false },
                },
                state: "OPEN",
              },
            },
          },
        }),
    ],
    [
      "pullRequest is null",
      () => Response.json({ data: { repository: { pullRequest: null } } }),
    ],
    ["pullRequest number mismatch", () => ({ number: 999, threads: [] })],
    [
      "malformed non-SHA headRefOid",
      () => ({ headRefOid: "not-a-sha", threads: [] }),
    ],
    [
      "missing state field",
      () =>
        Response.json({
          data: {
            repository: {
              pullRequest: {
                headRefOid: HEAD,
                number: 12,
                reviewDecision: null,
                reviewThreads: {
                  nodes: [],
                  pageInfo: { endCursor: null, hasNextPage: false },
                },
              },
            },
          },
        }),
    ],
    [
      "non-boolean isResolved node",
      () =>
        Response.json({
          data: {
            repository: {
              pullRequest: {
                headRefOid: HEAD,
                number: 12,
                reviewDecision: null,
                reviewThreads: {
                  nodes: [{ isResolved: "yes" }],
                  pageInfo: { endCursor: null, hasNextPage: false },
                },
                state: "OPEN",
              },
            },
          },
        }),
    ],
    [
      "null reviewThread node",
      () =>
        Response.json({
          data: {
            repository: {
              pullRequest: {
                headRefOid: HEAD,
                number: 12,
                reviewDecision: null,
                reviewThreads: {
                  nodes: [null],
                  pageInfo: { endCursor: null, hasNextPage: false },
                },
                state: "OPEN",
              },
            },
          },
        }),
    ],
    [
      "non-JSON 200 GraphQL response",
      () => new Response("<html>bad gateway</html>", { status: 200 }),
    ],
  ])(
    "refuses to pass on malformed or incomplete review response: %s",
    async (_label, reviewPages) => {
      const { deps, posted } = await createFixture({ reviewPages });
      await evaluateCommit(deps, HEAD);
      expect(posted[0]).toMatchObject({
        output: {
          title: "Waiting: the pull request's review state could not be read",
        },
        status: "in_progress",
      });
      expect(posted[0]).not.toHaveProperty("conclusion");
    }
  );

  test("review, thread and review_comment webhooks flip the gate while comment edits are ignored", async () => {
    let unresolved = true;
    const { deps, pending, posted } = await createFixture({
      reviewPages: () => ({
        threads: [{ isResolved: !unresolved }],
      }),
    });

    const commented = await handleRequest(
      await webhook("pull_request_review_comment", {
        action: "created",
        pull_request: { head: { sha: HEAD }, number: 12 },
      }),
      deps
    );
    expect(commented.status).toBe(202);
    await Promise.all(pending.splice(0));
    expect(posted.at(-1)).toMatchObject({
      conclusion: "failure",
      output: {
        title: "Blocked: the pull request has unresolved review findings",
      },
    });

    const edited = await handleRequest(
      await webhook("pull_request_review_comment", {
        action: "edited",
        pull_request: { head: { sha: HEAD }, number: 12 },
      }),
      deps
    );
    expect(edited.status).toBe(202);
    expect(pending).toHaveLength(0);
    expect(await edited.json()).toMatchObject({
      action: "edited",
      event: "pull_request_review_comment",
      ignored: true,
    });

    unresolved = false;
    const deleted = await handleRequest(
      await webhook("pull_request_review_comment", {
        action: "deleted",
        pull_request: { head: { sha: HEAD }, number: 12 },
      }),
      deps
    );
    expect(deleted.status).toBe(202);
    await Promise.all(pending.splice(0));
    expect(posted.at(-1)).toMatchObject({
      conclusion: "success",
      output: { title: "Passed: the checks passed" },
    });

    unresolved = true;
    const submitted = await handleRequest(
      await webhook("pull_request_review", {
        action: "submitted",
        pull_request: { head: { sha: HEAD }, number: 12 },
      }),
      deps
    );
    expect(submitted.status).toBe(202);
    await Promise.all(pending.splice(0));
    expect(posted.at(-1)).toMatchObject({ conclusion: "failure" });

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
    expect(posted.at(-1)).toMatchObject({ conclusion: "success" });

    const manifest = gateAppManifest(
      "https://forge.example",
      "http://127.0.0.1:4567/callback"
    );
    expect(manifest.default_events).toContain("pull_request_review_comment");
  });
});

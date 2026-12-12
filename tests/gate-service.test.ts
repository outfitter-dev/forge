import { describe, expect, test } from "bun:test";

import { parseExternalId } from "../src/gate-service/check-run.ts";
import {
  evaluateCommit,
  handleRequest,
  LAGGED_STATUS_WAITS_MS,
} from "../src/gate-service/gate.ts";
import type { GateDeps, GateEnv } from "../src/gate-service/gate.ts";
import {
  gateAppManifest,
  manifestFormPage,
} from "../src/gate-service/manifest.ts";
import { judgeStatuses, parseStatuses } from "../src/gate-service/status.ts";
import type { StatusPolicy } from "../src/gate-service/status.ts";
import { textBody } from "./fetch-fixtures.ts";

const HEAD = "a".repeat(40);
const OTHER = "b".repeat(40);
const BOT = 157_537_426;
const CONTEXT = "buildkite/forge-check";
const NOW = Date.parse("2026-12-07T15:00:05.000Z");
const POSTED = "2026-12-07T15:00:02Z";
const BUILD_URL = "https://buildkite.com/outfitter/forge-check/builds/7";
const encoder = new TextEncoder();

const policy: StatusPolicy = { context: CONTEXT, creatorId: BOT };

const status = (overrides: Record<string, unknown> = {}) => ({
  context: CONTEXT,
  created_at: POSTED,
  creator: { id: BOT, login: "buildkite[bot]" },
  description: "Build #7 passed (40 seconds)",
  state: "success",
  target_url: BUILD_URL,
  ...overrides,
});

const judge = (records: unknown[]) =>
  judgeStatuses(parseStatuses(records), policy);

describe("status judgment", () => {
  test("the Buildkite bot's final states map to outcomes", () => {
    expect(
      ["success", "failure", "error"].map((state) => {
        const result = judge([status({ state })]);
        return result.kind === "report" ? result.outcome : result.reason;
      })
    ).toEqual(["passed", "failed", "errored"]);
  });

  test("a pending newest status reports nothing yet", () => {
    expect(
      judge([
        status({ created_at: "2026-12-07T15:00:04Z", state: "pending" }),
        status(),
      ])
    ).toEqual({ kind: "ignore", reason: "status-pending" });
  });

  test("the newest trusted status wins, so a rebuild replaces the build before it", () => {
    const result = judge([
      status({ state: "failure" }),
      status({
        created_at: "2026-12-07T15:00:04Z",
        target_url: `${BUILD_URL}8`,
      }),
    ]);
    expect(result).toMatchObject({
      outcome: "passed",
      status: { targetUrl: `${BUILD_URL}8` },
    });
  });

  test("the same context from any other author never counts", () => {
    expect(
      judge([
        status({ creator: { id: 1, login: "someone" } }),
        status({ creator: { id: 41_898_282, login: "github-actions[bot]" } }),
        status({ creator: null }),
        status({ context: "buildkite/forge-check/extra" }),
      ])
    ).toEqual({ kind: "ignore", reason: "no-trusted-status" });
  });

  test("an untrusted newer status cannot hide the bot's result", () => {
    expect(
      judge([
        status({
          created_at: "2026-12-07T15:00:04Z",
          creator: { id: 1, login: "someone" },
          state: "success",
        }),
        status({ state: "failure" }),
      ])
    ).toMatchObject({ outcome: "failed" });
  });

  test("malformed entries drop out", () => {
    expect(parseStatuses([{ context: 1 }, null, status()])).toHaveLength(1);
    expect(parseStatuses({})).toEqual([]);
  });
});

interface Harness {
  deps: GateDeps;
  logs: Record<string, unknown>[];
  posted: Record<string, unknown>[];
  pending: Promise<unknown>[];
  requests: string[];
  /** Every wait the gate asked for, in milliseconds. */
  slept: number[];
  tokenBodies: unknown[];
}

const graphqlResponse = (init?: RequestInit): Response => {
  const payload = JSON.parse(textBody(init?.body ?? "{}")) as {
    query?: string;
    variables?: { number?: number };
  };
  if (payload.query?.includes("ForgePullRequestReviews") === true) {
    return Response.json({
      data: {
        repository: {
          pullRequest: {
            headRefOid: HEAD,
            number: payload.variables?.number ?? 12,
            reviewDecision: null,
            reviewThreads: {
              nodes: [],
              pageInfo: { endCursor: null, hasNextPage: false },
            },
            state: "OPEN",
          },
        },
      },
    });
  }
  return Response.json({ data: { repository: { mergeQueue: null } } });
};

const pull = (overrides: Record<string, unknown> = {}) => ({
  draft: false,
  head: { repo: { full_name: "outfitter-dev/forge" }, sha: HEAD },
  labels: [{ name: "documentation" }],
  number: 12,
  state: "open",
  ...overrides,
});

const harness = async (
  options: {
    env?: Partial<GateEnv>;
    pulls?: unknown[];
    /** Successive reads of the pull requests; the last one repeats. */
    pullReads?: unknown[][];
    statuses?: unknown[];
    /** Successive reads of the statuses; the last one repeats. */
    statusReads?: unknown[][];
  } = {}
): Promise<Harness> => {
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
  const requests: string[] = [];
  const logs: Record<string, unknown>[] = [];
  const pending: Promise<unknown>[] = [];
  const tokenBodies: unknown[] = [];
  let pullReads = 0;
  let statusReads = 0;
  const slept: number[] = [];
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
    ...options.env,
  };
  const repo = "https://api.github.com/repos/outfitter-dev/forge";
  // oxlint-disable-next-line require-await -- The fake must match the async fetch signature.
  const fetcher = async (
    input: string,
    init?: RequestInit
  ): Promise<Response> => {
    const method = init?.method ?? "GET";
    requests.push(`${method} ${input}`);
    if (input === `${repo}/installation`) {
      return Response.json({ id: 99 });
    }
    if (input === `${repo}/rules/branches/main?per_page=100&page=1`) {
      return Response.json([]);
    }
    if (input === "https://api.github.com/graphql") {
      return graphqlResponse(init);
    }
    if (input === "https://api.github.com/app/installations/99/access_tokens") {
      tokenBodies.push(JSON.parse(textBody(init?.body)));
      return Response.json({ token: "ghs_fixture" }, { status: 201 });
    }
    if (input === `${repo}/commits/${HEAD}/statuses?per_page=100`) {
      const reads = options.statusReads;
      if (reads !== undefined && reads.length > 0) {
        const index = Math.min(statusReads, reads.length - 1);
        statusReads += 1;
        return Response.json(reads[index]);
      }
      return Response.json(options.statuses ?? [status()]);
    }
    if (input === `${repo}/commits/${HEAD}/pulls?per_page=100`) {
      const reads = options.pullReads;
      if (reads !== undefined && reads.length > 0) {
        const index = Math.min(pullReads, reads.length - 1);
        pullReads += 1;
        const body = reads[index];
        return Array.isArray(body)
          ? Response.json(body)
          : new Response("unavailable", { status: 503 });
      }
      return Response.json(options.pulls ?? [pull()]);
    }
    if (input === `${repo}/check-runs` && method === "POST") {
      posted.push(JSON.parse(textBody(init?.body)) as Record<string, unknown>);
      return Response.json({ id: 5 }, { status: 201 });
    }
    return new Response("unexpected", { status: 500 });
  };
  return {
    deps: {
      env,
      fetch: fetcher,
      log: (event) => {
        logs.push(event);
      },
      now: () => NOW,
      sleep: (ms) => {
        slept.push(ms);
        return Promise.resolve();
      },
      waitUntil: (work) => {
        pending.push(work);
      },
    },
    logs,
    pending,
    posted,
    requests,
    slept,
    tokenBodies,
  };
};

describe("evaluation", () => {
  test("a passing status on a ready pull request passes the gate", async () => {
    const { deps, posted } = await harness();
    expect(await evaluateCommit(deps, HEAD)).toEqual({
      checkRunId: 5,
      corrected: false,
      latencyMs: 3000,
      outcome: "reported",
    });
    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatchObject({
      conclusion: "success",
      details_url: BUILD_URL,
      external_id: `status:${HEAD}`,
      head_sha: HEAD,
      name: "Forge gate",
      output: { title: "Passed: the checks passed" },
      status: "completed",
    });
  });

  test.each([
    [
      "a failed build",
      { statuses: [status({ state: "failure" })] },
      "Blocked: the checks failed",
    ],
    [
      "a canceled or errored build",
      { statuses: [status({ state: "error" })] },
      "Blocked: the checks errored or were canceled",
    ],
    [
      "a draft",
      { pulls: [pull({ draft: true })] },
      "Blocked: the pull request is a draft",
    ],
    [
      "the hold label",
      { pulls: [pull({ labels: [{ name: "forge:hold" }] })] },
      "Blocked: the pull request is on hold",
    ],
    [
      "a failed draft on hold",
      {
        pulls: [pull({ draft: true, labels: [{ name: "forge:hold" }] })],
        statuses: [status({ state: "failure" })],
      },
      "Blocked: the checks failed, the pull request is a draft, the pull request is on hold",
    ],
  ])("%s fails the gate", async (_name, options, title) => {
    const { deps, posted } = await harness(options);
    await evaluateCommit(deps, HEAD);
    expect(posted[0]).toMatchObject({
      conclusion: "failure",
      output: { title },
    });
  });

  test("the hold label matches regardless of ASCII case", async () => {
    const { deps, posted } = await harness({
      pulls: [pull({ labels: [{ name: "Forge:HOLD" }] })],
    });
    await evaluateCommit(deps, HEAD);
    expect(posted[0]).toMatchObject({
      conclusion: "failure",
      output: { title: "Blocked: the pull request is on hold" },
    });
  });

  test.each([
    [
      "a draft",
      pull({ draft: true, number: 13 }),
      "the pull request is a draft",
    ],
    [
      "on hold",
      pull({ labels: [{ name: "forge:hold" }], number: 13 }),
      "the pull request is on hold",
    ],
  ])(
    "a second pull request on the same commit that is %s blocks it",
    async (_name, second, reason) => {
      const { deps, posted } = await harness({ pulls: [pull(), second] });
      await evaluateCommit(deps, HEAD);
      expect(posted[0]).toMatchObject({
        conclusion: "failure",
        output: { title: `Blocked: ${reason}` },
      });
    }
  );

  test("a hold that lands while posting is corrected by the read after", async () => {
    const { deps, posted } = await harness({
      pullReads: [[pull()], [pull({ labels: [{ name: "forge:hold" }] })]],
    });
    const result = await evaluateCommit(deps, HEAD);
    expect(posted.map((run) => run.conclusion)).toEqual(["success", "failure"]);
    expect(result).toMatchObject({ corrected: true, outcome: "reported" });
  });

  test("a failed read after posting keeps the posted check and says so", async () => {
    const { deps, posted } = await harness({
      pullReads: [[pull()], "boom" as unknown as unknown[]],
    });
    const result = await evaluateCommit(deps, HEAD);
    expect(posted).toHaveLength(1);
    expect(result).toMatchObject({ corrected: false, outcome: "reported" });
    expect(result).toHaveProperty("recheckError");
  });

  test("an unchanged read after posting posts nothing more", async () => {
    const { deps, posted } = await harness();
    const result = await evaluateCommit(deps, HEAD);
    expect(posted).toHaveLength(1);
    expect(result).toMatchObject({ corrected: false });
  });

  test("a hold label on another name does not hold", async () => {
    const { deps, posted } = await harness({
      pulls: [pull({ labels: [{ name: "forge:hold-later" }, "forge:hold"] })],
    });
    await evaluateCommit(deps, HEAD);
    expect(posted[0]).toMatchObject({ conclusion: "success" });
  });

  test("the installation token is narrowed to forge and read-only statuses", async () => {
    const { deps, tokenBodies } = await harness();
    await evaluateCommit(deps, HEAD);
    expect(tokenBodies).toEqual([
      {
        permissions: {
          checks: "write",
          contents: "read",
          metadata: "read",
          pull_requests: "read",
          statuses: "read",
        },
        repositories: ["forge"],
      },
    ]);
  });

  test.each([
    ["no pull request", []],
    ["a closed pull request", [pull({ state: "closed" })]],
    [
      "an older commit",
      [
        pull({
          head: { repo: { full_name: "outfitter-dev/forge" }, sha: OTHER },
        }),
      ],
    ],
    [
      "a fork's pull request",
      [pull({ head: { repo: { full_name: "someone/forge" }, sha: HEAD } })],
    ],
  ])("%s gets no check", async (_name, pulls) => {
    const { deps, posted } = await harness({ pulls });
    expect(await evaluateCommit(deps, HEAD)).toEqual({
      outcome: "skipped",
      reason: "not-an-open-pull-request-head",
    });
    expect(posted).toHaveLength(0);
  });

  test("no trusted status posts nothing", async () => {
    const { deps, posted } = await harness({
      statuses: [status({ creator: { id: 1, login: "someone" } })],
    });
    expect(await evaluateCommit(deps, HEAD)).toEqual({
      outcome: "skipped",
      reason: "no-trusted-status",
    });
    expect(posted).toHaveLength(0);
  });

  test.each([
    ["the App key", { GITHUB_APP_PRIVATE_KEY: undefined }],
    ["a creator ID", { BUILDKITE_STATUS_CREATOR_ID: "" }],
    ["a hold label", { FORGE_HOLD_LABEL: " " }],
  ])("without %s nothing is read or posted", async (_name, env) => {
    const { deps, requests } = await harness({ env });
    const result = await evaluateCommit(deps, HEAD);
    expect(result.outcome).toBe("skipped");
    expect(requests).toEqual([]);
  });
});

const hmac = async (secret: string, data: string) => {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { hash: "SHA-256", name: "HMAC" },
    false,
    ["sign"]
  );
  return Array.from(
    new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(data))),
    (byte) => byte.toString(16).padStart(2, "0")
  ).join("");
};

const githubRequest = async (
  event: string,
  payload: Record<string, unknown>,
  secret = "gh-secret"
) => {
  const body = JSON.stringify({
    repository: { full_name: "outfitter-dev/forge" },
    ...payload,
  });
  return new Request("https://forge.example/webhooks/github", {
    body,
    headers: {
      "x-github-event": event,
      "x-hub-signature-256": `sha256=${await hmac(secret, body)}`,
    },
    method: "POST",
  });
};

describe("routes", () => {
  test("a signed delivery for another repository mints no token", async () => {
    const { deps, pending, requests } = await harness();
    await handleRequest(
      await githubRequest("status", {
        context: CONTEXT,
        repository: { full_name: "other/repository" },
        sha: HEAD,
        state: "success",
      }),
      deps
    );
    expect(pending).toHaveLength(0);
    expect(requests).toHaveLength(0);
  });
  test("a signed final status answers at once and evaluates in the background", async () => {
    const { deps, logs, pending, posted } = await harness();
    const response = await handleRequest(
      await githubRequest("status", {
        context: CONTEXT,
        sha: HEAD,
        state: "success",
      }),
      deps
    );
    expect(response.status).toBe(202);
    await Promise.all(pending);
    expect(posted).toHaveLength(1);
    expect(logs[0]).toMatchObject({
      event: "gate.evaluated",
      outcome: "reported",
      sha: HEAD,
      source: "github:status.success",
    });
  });

  test.each([
    ["another context", { context: "ci/other", sha: HEAD, state: "success" }],
    ["a malformed commit", { context: CONTEXT, sha: "HEAD", state: "success" }],
  ])("%s wakes nothing", async (_name, payload) => {
    const { deps, pending } = await harness();
    const response = await handleRequest(
      await githubRequest("status", payload),
      deps
    );
    expect(response.status).toBe(202);
    expect(pending).toHaveLength(0);
  });

  test("a final status the API does not list yet is read again until it appears", async () => {
    const pendingStatus = status({
      created_at: "2026-01-01T00:00:00Z",
      state: "pending",
    });
    const { deps, logs, pending, posted, slept } = await harness({
      statusReads: [
        [pendingStatus],
        [pendingStatus],
        [status(), pendingStatus],
      ],
    });
    await handleRequest(
      await githubRequest("status", {
        context: CONTEXT,
        sha: HEAD,
        state: "success",
      }),
      deps
    );
    await Promise.all(pending);
    expect(slept).toEqual([1000, 2000]);
    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatchObject({ conclusion: "success" });
    expect(logs[0]).toMatchObject({ lagRetries: 2, outcome: "reported" });
  });

  test("a lag that never clears reports blocking pending after the last wait", async () => {
    const { deps, logs, pending, posted, slept } = await harness({
      statuses: [status({ state: "pending" })],
    });
    await handleRequest(
      await githubRequest("status", {
        context: CONTEXT,
        sha: HEAD,
        state: "success",
      }),
      deps
    );
    await Promise.all(pending);
    expect(slept).toEqual([...LAGGED_STATUS_WAITS_MS]);
    expect(posted[0]).toMatchObject({
      output: { title: "Waiting: the checks are still running" },
      status: "in_progress",
    });
    expect(logs[0]).toMatchObject({
      lagRetries: LAGGED_STATUS_WAITS_MS.length,
      outcome: "reported",
    });
  });

  test("a pull request change does not wait for a pending build", async () => {
    const { deps, pending, posted, slept } = await harness({
      statuses: [status({ state: "pending" })],
    });
    await handleRequest(
      await githubRequest("pull_request", {
        action: "labeled",
        pull_request: { head: { sha: HEAD } },
      }),
      deps
    );
    await Promise.all(pending);
    expect(slept).toEqual([]);
    expect(posted[0]).toMatchObject({ status: "in_progress" });
    expect(posted[0]).not.toHaveProperty("conclusion");
  });

  test("Re-evaluate on the check run reads the same commit again", async () => {
    const { deps, pending, posted } = await harness();
    const response = await handleRequest(
      await githubRequest("check_run", {
        action: "requested_action",
        check_run: { external_id: `status:${HEAD}` },
        requested_action: { identifier: "reevaluate" },
      }),
      deps
    );
    expect(response.status).toBe(202);
    await Promise.all(pending);
    expect(posted).toHaveLength(1);
  });

  test.each(["labeled", "unlabeled", "ready_for_review", "converted_to_draft"])(
    "a pull request %s event re-decides its head",
    async (action) => {
      const { deps, logs, pending, posted } = await harness();
      const response = await handleRequest(
        await githubRequest("pull_request", {
          action,
          pull_request: { head: { sha: HEAD } },
        }),
        deps
      );
      expect(response.status).toBe(202);
      await Promise.all(pending);
      expect(posted).toHaveLength(1);
      expect(logs[0]).toMatchObject({
        source: `github:pull_request.${action}`,
      });
    }
  );

  test("a new push refreshes its current head and queue membership", async () => {
    const { deps, pending } = await harness();
    const response = await handleRequest(
      await githubRequest("pull_request", {
        action: "synchronize",
        pull_request: { head: { sha: HEAD } },
      }),
      deps
    );
    expect(response.status).toBe(202);
    expect(pending).toHaveLength(1);
    await Promise.all(pending);
  });

  test("an unsigned GitHub delivery is refused", async () => {
    const { deps, pending } = await harness();
    const response = await handleRequest(
      await githubRequest(
        "status",
        { context: CONTEXT, sha: HEAD, state: "success" },
        "wrong"
      ),
      deps
    );
    expect(response.status).toBe(401);
    expect(pending).toHaveLength(0);
  });

  test("the Buildkite webhook route is gone", async () => {
    const { deps } = await harness();
    const response = await handleRequest(
      new Request("https://forge.example/webhooks/buildkite", {
        body: "{}",
        method: "POST",
      }),
      deps
    );
    expect(response.status).toBe(404);
  });

  test("the manifest form stays off the Worker and asks for no admin rights", async () => {
    const { deps } = await harness();
    const setup = await handleRequest(
      new Request(
        "https://forge.example/setup/github-app/callback?code=abcdefgh"
      ),
      deps
    );
    expect(setup.status).toBe(404);
    const manifest = gateAppManifest(
      "https://forge.example",
      "http://127.0.0.1:4567/callback"
    );
    expect(manifest.default_events).toContain("status");
    expect(manifest.default_permissions.statuses).toBe("read");
    const html = manifestFormPage({
      manifest,
      organization: "outfitter-dev",
      state: "s<t>",
    });
    expect(html).toContain(
      "https://github.com/organizations/outfitter-dev/settings/apps/new?state=s%3Ct%3E"
    );
    expect(html).toContain("https://forge.example/webhooks/github");
    expect(html).toContain("http://127.0.0.1:4567/callback");
    expect(html).not.toContain("administration");
    expect(html).not.toContain("<t>");
  });

  test("external IDs round-trip and reject other shapes", () => {
    expect(parseExternalId(`status:${HEAD}`)).toBe(HEAD);
    expect(parseExternalId("buildkite:forge:7")).toBeNull();
    expect(parseExternalId("status:HEAD")).toBeNull();
    expect(parseExternalId(7)).toBeNull();
  });
});

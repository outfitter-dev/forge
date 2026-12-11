import { describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";

import { GateCoordinator } from "../src/gate-service/coordinator.ts";
import type {
  CoordinatorState,
  CoordinatorStore,
} from "../src/gate-service/coordinator.ts";
import type { GateDeps, GateEnv, GateJob } from "../src/gate-service/gate.ts";
import {
  configuredRepositories,
  resolveRepositoryEnv,
} from "../src/gate-service/repositories.ts";
import worker from "../src/gate-service/worker-handler.ts";
import type { WorkerGateEnv } from "../src/gate-service/worker-handler.ts";

const SECRET = "multi-repo-webhook-secret";
const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const NOW = Date.parse("2026-12-10T21:00:00Z");

const baseEnv = (overrides: Partial<GateEnv> = {}): GateEnv => ({
  BUILDKITE_STATUS_CONTEXT: "buildkite/forge-check",
  BUILDKITE_STATUS_CREATOR_ID: "157537426",
  FORGE_HOLD_LABEL: "forge:hold",
  FORGE_REPOSITORIES: JSON.stringify({
    "outfitter-dev/auth": "buildkite/auth-check",
    "outfitter-dev/climb": "buildkite/climb-check",
    "outfitter-dev/forge": "buildkite/forge-check",
    "outfitter-dev/logbook": "buildkite/logbook-check",
    "outfitter-dev/outpost": "buildkite/outpost-check",
    "outfitter-dev/ropes": "buildkite/ropes-check",
  }),
  FORGE_REPOSITORY: "outfitter-dev/forge",
  GITHUB_APP_CLIENT_ID: "Iv23test",
  GITHUB_ORGANIZATION: "outfitter-dev",
  GITHUB_WEBHOOK_SECRET: SECRET,
  PUBLIC_URL: "https://forge.outfitter.dev",
  ...overrides,
});

const signedWebhook = (
  event: string,
  payload: Record<string, unknown>
): Request => {
  const body = JSON.stringify(payload);
  const sig = `sha256=${createHmac("sha256", SECRET).update(body).digest("hex")}`;
  return new Request("https://forge.outfitter.dev/webhooks/github", {
    body,
    headers: {
      "content-type": "application/json",
      "x-github-event": event,
      "x-hub-signature-256": sig,
    },
    method: "POST",
  });
};

describe("multi-repository allowlist parsing", () => {
  test("falls back to single FORGE_REPOSITORY when FORGE_REPOSITORIES is omitted", () => {
    const env = baseEnv({ FORGE_REPOSITORIES: undefined });
    expect(resolveRepositoryEnv(env, "outfitter-dev/forge")).toBe(env);
    expect(resolveRepositoryEnv(env, "outfitter-dev/climb")).toBeNull();
  });

  test("resolves each configured repository with its own status context", () => {
    const env = baseEnv();
    const climb = resolveRepositoryEnv(env, "outfitter-dev/climb");
    expect(climb?.FORGE_REPOSITORY).toBe("outfitter-dev/climb");
    expect(climb?.BUILDKITE_STATUS_CONTEXT).toBe("buildkite/climb-check");
    const logbook = resolveRepositoryEnv(env, "outfitter-dev/logbook");
    expect(logbook?.FORGE_REPOSITORY).toBe("outfitter-dev/logbook");
    expect(logbook?.BUILDKITE_STATUS_CONTEXT).toBe("buildkite/logbook-check");
    expect(resolveRepositoryEnv(env, "outfitter-dev/unknown")).toBeNull();
  });

  test.each([
    ["malformed JSON", "{bad"],
    ["empty object", "{}"],
    ["array", '["outfitter-dev/forge"]'],
    [
      "wrong organization",
      JSON.stringify({ "other-org/climb": "buildkite/climb-check" }),
    ],
    [
      "traversal repo name",
      JSON.stringify({ "outfitter-dev/..": "buildkite/climb-check" }),
    ],
    [
      "case-insensitive duplicate",
      JSON.stringify({
        "outfitter-dev/Climb": "buildkite/climb-check",
        "outfitter-dev/climb": "buildkite/climb-check",
      }),
    ],
    [
      "non-buildkite context",
      JSON.stringify({ "outfitter-dev/climb": "ci/climb-check" }),
    ],
    [
      "context with whitespace",
      JSON.stringify({ "outfitter-dev/climb": "buildkite/climb check" }),
    ],
    ["non-string context", JSON.stringify({ "outfitter-dev/climb": 123 })],
  ])("fails closed across all repositories on %s", (_label, raw) => {
    const env = baseEnv({ FORGE_REPOSITORIES: raw });
    expect(configuredRepositories(env)).toBeNull();
    expect(resolveRepositoryEnv(env, "outfitter-dev/forge")).toBeNull();
    expect(resolveRepositoryEnv(env, "outfitter-dev/climb")).toBeNull();
  });
});

const createKey = async (): Promise<CryptoKey> => {
  const pair = await crypto.subtle.generateKey(
    {
      hash: "SHA-256",
      modulusLength: 2048,
      name: "RSASSA-PKCS1-v1_5",
      publicExponent: new Uint8Array([1, 0, 1]),
    },
    false,
    ["sign", "verify"]
  );
  return pair.privateKey;
};

describe("multi-repository routing and coordinator isolation", () => {
  test("routes webhooks to isolated per-repo coordinators and mints single-repo tokens", async () => {
    const key = await createKey();
    const routed: string[] = [];
    const tokenRequests: unknown[] = [];
    const checkRunUrls: string[] = [];
    const checkRunPayloads: object[] = [];
    const stores = new Map<string, CoordinatorState | undefined>();
    const alarms = new Map<string, number | null>();

    const mockFetch: GateDeps["fetch"] = (input, init) => {
      const url = input;
      if (url.endsWith("/repos/outfitter-dev/climb/installation")) {
        return Promise.resolve(Response.json({ id: 190_120_092 }));
      }
      if (url.endsWith("/app/installations/190120092/access_tokens")) {
        tokenRequests.push(JSON.parse(String(init?.body ?? "{}")));
        return Promise.resolve(
          Response.json({ token: "ghs_climb_only" }, { status: 201 })
        );
      }
      if (
        url.endsWith(
          `/repos/outfitter-dev/climb/commits/${HEAD}/statuses?per_page=100`
        )
      ) {
        return Promise.resolve(
          Response.json([
            {
              context: "buildkite/climb-check",
              created_at: "2026-12-10T20:59:58Z",
              creator: { id: 157_537_426, login: "buildkite[bot]" },
              description: "Build #1 passed",
              id: 101,
              state: "success",
              target_url:
                "https://buildkite.com/outfitter/climb-check/builds/1",
            },
          ])
        );
      }
      if (
        url.endsWith(
          `/repos/outfitter-dev/climb/commits/${HEAD}/pulls?per_page=100`
        )
      ) {
        return Promise.resolve(
          Response.json([
            {
              base: {
                ref: "main",
                repo: { full_name: "outfitter-dev/climb" },
                sha: BASE,
              },
              draft: false,
              head: { repo: { full_name: "outfitter-dev/climb" }, sha: HEAD },
              labels: [],
              number: 131,
              state: "open",
            },
          ])
        );
      }
      if (url.includes("/repos/outfitter-dev/climb/rules/branches/main")) {
        return Promise.resolve(Response.json([]));
      }
      if (url.endsWith("/graphql")) {
        const body = String(init?.body ?? "");
        if (body.includes("mergeQueue")) {
          return Promise.resolve(
            Response.json({
              data: {
                repository: {
                  mergeQueue: null,
                  ref: { target: { oid: BASE } },
                },
              },
            })
          );
        }
        return Promise.resolve(
          Response.json({
            data: {
              repository: {
                pullRequest: {
                  headRefOid: HEAD,
                  number: 131,
                  reviewDecision: null,
                  reviewThreads: {
                    nodes: [],
                    pageInfo: { endCursor: null, hasNextPage: false },
                  },
                  state: "OPEN",
                },
              },
            },
          })
        );
      }
      if (url.endsWith("/repos/outfitter-dev/climb/check-runs")) {
        checkRunUrls.push(url);
        const payload: unknown = JSON.parse(String(init?.body ?? "{}"));
        if (typeof payload === "object" && payload !== null) {
          checkRunPayloads.push(payload);
        }
        return Promise.resolve(Response.json({ id: 555_001 }, { status: 201 }));
      }
      return Promise.reject(new Error(`Unexpected fetch: ${url}`));
    };

    const makeCoordinator = (name: string, env: GateEnv) => {
      const store: CoordinatorStore = {
        read: () => structuredClone(stores.get(name)),
        save: (next, alarmAt) => {
          stores.set(name, structuredClone(next));
          alarms.set(name, alarmAt);
          return Promise.resolve();
        },
      };
      const deps: GateDeps = {
        env,
        fetch: mockFetch,
        log: () => {},
        now: () => NOW,
        sleep: () => Promise.resolve(),
        waitUntil: () => {},
      };
      return new GateCoordinator(store, deps);
    };

    const env: WorkerGateEnv = {
      ...baseEnv({ GITHUB_APP_PRIVATE_KEY: key }),
      FORGE_GATE_COORDINATOR: {
        getByName: (name) => ({
          accept: async (job: GateJob) => {
            routed.push(name);
            const coordinator = makeCoordinator(name, env);
            await coordinator.receive(job);
            await coordinator.drain();
          },
        }),
      },
    };

    const ctx = { waitUntil: () => {} };

    // 1. Wrong context for climb is ignored.
    const wrongContext = await worker.fetch(
      signedWebhook("status", {
        context: "buildkite/forge-check",
        repository: { full_name: "outfitter-dev/climb" },
        sha: HEAD,
        state: "success",
      }),
      env,
      ctx
    );
    expect(wrongContext.status).toBe(202);
    expect(await wrongContext.json()).toMatchObject({ ignored: true });
    expect(routed).toEqual([]);

    // 2. Unconfigured repository is ignored.
    const unconfigured = await worker.fetch(
      signedWebhook("status", {
        context: "buildkite/unknown-check",
        repository: { full_name: "outfitter-dev/unknown" },
        sha: HEAD,
        state: "success",
      }),
      env,
      ctx
    );
    expect(unconfigured.status).toBe(202);
    expect(await unconfigured.json()).toMatchObject({
      ignored: true,
      reason: "repository-not-configured",
    });
    expect(routed).toEqual([]);

    // 3. Configured repository routes to its isolated DO and mints a single-repo token.
    const accepted = await worker.fetch(
      signedWebhook("status", {
        context: "buildkite/climb-check",
        repository: { full_name: "outfitter-dev/climb" },
        sha: HEAD,
        state: "success",
      }),
      env,
      ctx
    );
    expect(accepted.status).toBe(202);
    expect(await accepted.json()).toEqual({ accepted: true });
    expect(routed).toEqual(["outfitter-dev/climb:main"]);
    expect(tokenRequests).toEqual([
      {
        permissions: {
          checks: "write",
          contents: "read",
          metadata: "read",
          pull_requests: "read",
          statuses: "read",
        },
        repositories: ["climb"],
      },
    ]);
    expect(checkRunUrls).toEqual([
      "https://api.github.com/repos/outfitter-dev/climb/check-runs",
    ]);
    expect(checkRunPayloads[0]).toMatchObject({
      conclusion: "success",
      head_sha: HEAD,
      name: "Forge gate",
    });
    expect(stores.get("outfitter-dev/climb:main")?.repository).toBe(
      "outfitter-dev/climb"
    );

    // 4. Bound coordinator rejects cross-repository jobs.
    const bound = makeCoordinator("outfitter-dev/climb:main", env);
    await expect(
      bound.receive({
        options: {},
        repository: "outfitter-dev/ropes",
        sha: HEAD,
        source: "github:status.success",
      })
    ).rejects.toThrow("Forge coordinator repository mismatch");

    // 5. Removing climb from FORGE_REPOSITORIES fails closed on receive()
    //    and stops alarms cleanly when pending work remains, resuming on re-enable.
    const pendingState = stores.get("outfitter-dev/climb:main");
    if (pendingState !== undefined) {
      pendingState.work[HEAD] = {
        generation: pendingState.generation + 1,
        job: {
          options: {},
          repository: "outfitter-dev/climb",
          sha: HEAD,
          source: "github:status.pending",
        },
        pending: true,
      };
      stores.set("outfitter-dev/climb:main", pendingState);
      alarms.set("outfitter-dev/climb:main", NOW + 5000);
    }
    const removedEnv = baseEnv({
      FORGE_REPOSITORIES: JSON.stringify({
        "outfitter-dev/forge": "buildkite/forge-check",
      }),
      GITHUB_APP_PRIVATE_KEY: key,
    });
    const removed = makeCoordinator("outfitter-dev/climb:main", removedEnv);
    await expect(
      removed.receive({
        options: {},
        repository: "outfitter-dev/climb",
        sha: HEAD,
        source: "github:status.success",
      })
    ).rejects.toThrow("Repository is not configured for Forge gate");
    const callsBeforeDisabledDrain = checkRunUrls.length;
    await removed.drain();
    expect(alarms.get("outfitter-dev/climb:main")).toBeNull();
    expect(checkRunUrls.length).toBe(callsBeforeDisabledDrain);
    await removed.recover();
    expect(alarms.get("outfitter-dev/climb:main")).toBeNull();

    // 6. Re-enabling climb resumes retained work on recover() + drain().
    const resumed = makeCoordinator("outfitter-dev/climb:main", env);
    await resumed.recover();
    expect(alarms.get("outfitter-dev/climb:main")).not.toBeNull();
    await resumed.drain();
    expect(checkRunUrls.length).toBe(callsBeforeDisabledDrain + 1);
  });
});

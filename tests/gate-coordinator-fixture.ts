import { GateCoordinator } from "../src/gate-service/coordinator.ts";
import type {
  CoordinatorState,
  CoordinatorStore,
} from "../src/gate-service/coordinator.ts";
import type { GateDeps, GateJob } from "../src/gate-service/gate.ts";
import worker from "../src/gate-service/worker-handler.ts";
import { textBody } from "./fetch-fixtures.ts";
import { jsonRecord, reviewQuery } from "./json-fixtures.ts";

export const CANDIDATE = "c".repeat(40);
export const HEAD = "a".repeat(40);
export const BASE = "b".repeat(40);
export const REPOSITORY = "outfitter-dev/forge";
const NOW = Date.parse("2026-12-07T20:00:00Z");
const connection = <T>(nodes: T[]) => ({
  nodes,
  pageInfo: { hasNextPage: false },
});

export const coordinatorFixture = async () => {
  let state: CoordinatorState | undefined;
  let alarmAt: number | null = null;
  const store: CoordinatorStore = {
    read: () => structuredClone(state),
    save: (next, alarm) => {
      state = structuredClone(next);
      alarmAt = alarm;
      return Promise.resolve();
    },
  };
  const control: {
    merged: boolean;
    closed: boolean;
    mergeSha: string | null;
    mergeAt: string | null;
    mainSha: string;
    pullReadable: boolean;
    /** Whether the paged review read of a pull request succeeds. */
    reviewReadable: boolean;
    /** The first queued pull request's review threads, resolved or not. */
    threads: boolean[];
    /** A `Link` header for the commit's pull request list. */
    pullsLink?: string;
    beforeWrite: ((body: Record<string, unknown>) => Promise<void>) | undefined;
    candidateAlsoPr: boolean;
    candidateState: string;
    statusTime: string;
    held: boolean;
    draft: boolean;
    queueAvailable: boolean;
    queuePresent: boolean;
    queueRulePresent?: boolean;
    rulesAvailable: boolean;
    maxEntriesToBuild: number;
    maxEntriesToMerge: number;
    queueHead: string | null;
    queueSourceHead: string;
    queuePullNumber: number;
    pullNumber: number;
    /**
     * `waiting` adds an entrant without a generated commit; `stacked` adds a
     * layer built on the first candidate that targets the first PR's branch.
     */
    secondEntrant: boolean | "waiting" | "stacked";
    queueState: string;
    sourceState: string;
    writesAvailable: boolean;
    failingSha?: string;
    /** Statuses from other contexts, newer than Buildkite's, by commit. */
    foreignStatuses: Map<string, number>;
    /** Commits whose reads all fail, for a backlog of retained work. */
    failingShas: Set<string>;
    /** Trusted status state by commit, overriding the two shared states. */
    states: Map<string, string>;
  } = {
    beforeWrite: undefined,
    candidateAlsoPr: false,
    candidateState: "success",
    closed: false,
    draft: false,
    failingShas: new Set(),
    foreignStatuses: new Map(),
    held: false,
    mainSha: BASE,
    maxEntriesToBuild: 1,
    maxEntriesToMerge: 1,
    mergeAt: null,
    mergeSha: null,
    merged: false,
    pullNumber: 12,
    pullReadable: true,
    queueAvailable: true,
    queueHead: CANDIDATE,
    queuePresent: true,
    queuePullNumber: 12,
    queueSourceHead: HEAD,
    queueState: "AWAITING_CHECKS",
    reviewReadable: true,
    rulesAvailable: true,
    secondEntrant: false,
    sourceState: "success",
    states: new Map(),
    statusTime: "2026-12-07T19:59:55Z",
    threads: [],
    writesAvailable: true,
  };
  const key = await crypto.subtle.generateKey(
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
  const mappingBeforeGreen: boolean[] = [];
  const logs: Record<string, unknown>[] = [];
  const waiting: Promise<unknown>[] = [];
  const routed: string[] = [];
  /** The fixture's time, which a test moves forward to reach an alarm. */
  const clock = { now: NOW };
  const sleeps: number[] = [];
  const statusReads: string[] = [];
  const queueResponse = (): Response => {
    if (!control.queueAvailable) {
      return new Response("unavailable", { status: 503 });
    }
    return Response.json({
      data: {
        repository: {
          mergeQueue: control.queuePresent
            ? {
                entries: connection([
                  {
                    baseCommit: { oid: BASE },
                    headCommit:
                      control.queueHead === null
                        ? null
                        : { oid: control.queueHead },
                    id: "entry",
                    position: 1,
                    pullRequest: {
                      baseRefName: "main",
                      baseRefOid: BASE,
                      headRefName: "layer-one",
                      headRefOid: control.queueSourceHead,
                      headRepository: { nameWithOwner: REPOSITORY },
                      isDraft: false,
                      labels: connection(
                        control.held ? [{ name: "forge:hold" }] : []
                      ),
                      number: control.queuePullNumber,
                      reviewDecision: null,
                      reviewThreads: {
                        nodes: control.threads
                          .slice(0, 100)
                          .map((isResolved) => ({ isResolved })),
                        pageInfo: { hasNextPage: control.threads.length > 100 },
                      },
                      state: "OPEN",
                    },
                    state: control.queueState,
                  },
                  ...(control.secondEntrant === false
                    ? []
                    : [
                        {
                          baseCommit: {
                            oid:
                              control.secondEntrant === "stacked" &&
                              control.queueHead !== null
                                ? control.queueHead
                                : BASE,
                          },
                          headCommit:
                            control.secondEntrant === "waiting"
                              ? null
                              : { oid: "d".repeat(40) },
                          id: "second",
                          position: 2,
                          pullRequest: {
                            baseRefName:
                              control.secondEntrant === "stacked"
                                ? "layer-one"
                                : "main",
                            baseRefOid: BASE,
                            headRefName: "layer-two",
                            headRefOid: "e".repeat(40),
                            headRepository: { nameWithOwner: REPOSITORY },
                            isDraft: false,
                            labels: connection([]),
                            number: 99,
                            reviewDecision: null,
                            reviewThreads: connection([]),
                            state: "OPEN",
                          },
                          state: "QUEUED",
                        },
                      ]),
                ]),
              }
            : null,
          ref: { target: { oid: control.mainSha } },
        },
      },
    });
  };
  const writeResponse = async (init?: RequestInit): Promise<Response> => {
    if (!control.writesAvailable) {
      return new Response("unavailable", { status: 503 });
    }
    const body = jsonRecord(textBody(init?.body));
    await control.beforeWrite?.(body);
    if (body.head_sha === CANDIDATE && body.conclusion === "success") {
      mappingBeforeGreen.push(
        store.read()?.candidates[CANDIDATE] !== undefined
      );
    }
    posted.push(body);
    return Response.json({ id: posted.length });
  };
  const rulesResponse = (): Response => {
    if (!control.rulesAvailable) {
      return new Response("unavailable", { status: 503 });
    }
    return Response.json(
      (control.queueRulePresent ?? control.queuePresent)
        ? [
            {
              parameters: {
                max_entries_to_build: control.maxEntriesToBuild,
                max_entries_to_merge: control.maxEntriesToMerge,
              },
              type: "merge_queue",
            },
          ]
        : []
    );
  };
  const pullResponse = (): Response => {
    if (!control.pullReadable) {
      return new Response("unavailable", { status: 503 });
    }
    return Response.json({
      base: { ref: "main", repo: { full_name: REPOSITORY } },
      head: {
        repo: { full_name: REPOSITORY },
        sha: control.queueSourceHead,
      },
      merge_commit_sha: control.mergeSha,
      merged: control.merged,
      merged_at: control.mergeAt,
      number: control.pullNumber,
      state: control.closed ? "closed" : "open",
    });
  };
  const statusResponse = (sha: string | undefined, input: string): Response => {
    const foreign = control.foreignStatuses.get(sha ?? "") ?? 0;
    // GitHub lists a commit's statuses newest first, 100 to a page here.
    const all = [
      ...Array.from({ length: foreign }, (_, index) => ({
        context: `ci/other-${index}`,
        created_at: "2026-12-07T19:59:58Z",
        creator: { id: 1, login: "someone" },
        description: null,
        state: "success",
        target_url: null,
      })),
      {
        context: "buildkite/forge-check",
        created_at: control.statusTime,
        creator: { id: 157_537_426, login: "buildkite[bot]" },
        description: "fixture build",
        state:
          control.states.get(sha ?? "") ??
          (sha === CANDIDATE ? control.candidateState : control.sourceState),
        target_url: "https://example.com/build",
      },
    ];
    const url = new URL(input);
    const page = Number(url.searchParams.get("page") ?? "1");
    const headers = new Headers();
    if (page * 100 < all.length) {
      url.searchParams.set("page", String(page + 1));
      headers.set("link", `<${url.href}>; rel="next"`);
    }
    return Response.json(all.slice((page - 1) * 100, page * 100), { headers });
  };
  const prHeads = new Map<number, string>([[12, HEAD]]);
  const graphqlResponse = (init?: RequestInit): Response => {
    const payload = reviewQuery(textBody(init?.body ?? "{}"));
    if (payload !== null) {
      if (!control.reviewReadable) {
        return new Response("unavailable", { status: 503 });
      }
      const { after, number } = payload;
      const start = after === null ? 0 : Number(after);
      const threads = number === control.queuePullNumber ? control.threads : [];
      const more = start + 100 < threads.length;
      return Response.json({
        data: {
          repository: {
            pullRequest: {
              headRefOid: prHeads.get(number) ?? HEAD,
              number,
              reviewDecision: null,
              reviewThreads: {
                nodes: threads
                  .slice(start, start + 100)
                  .map((isResolved) => ({ isResolved })),
                pageInfo: {
                  endCursor: more ? String(start + 100) : null,
                  hasNextPage: more,
                },
              },
              state: "OPEN",
            },
          },
        },
      });
    }
    return queueResponse();
  };
  const pullsResponse = (sha: string | undefined): Response => {
    if (sha === CANDIDATE && !control.candidateAlsoPr) {
      return Response.json([]);
    }
    const number = sha === HEAD ? 12 : 99;
    if (sha !== undefined) {
      prHeads.set(number, sha);
    }
    return Response.json(
      [
        {
          draft: control.draft && sha === HEAD,
          head: { repo: { full_name: REPOSITORY }, sha },
          labels: control.held && sha === HEAD ? [{ name: "forge:hold" }] : [],
          number,
          state: control.closed ? "closed" : "open",
        },
      ],
      control.pullsLink === undefined
        ? {}
        : { headers: { link: control.pullsLink } }
    );
  };
  const deps: GateDeps = {
    env: {
      BUILDKITE_STATUS_CONTEXT: "buildkite/forge-check",
      BUILDKITE_STATUS_CREATOR_ID: "157537426",
      FORGE_HOLD_LABEL: "forge:hold",
      FORGE_REPOSITORY: REPOSITORY,
      GITHUB_APP_CLIENT_ID: "fixture",
      GITHUB_APP_PRIVATE_KEY: key.privateKey,
      GITHUB_ORGANIZATION: "outfitter-dev",
      GITHUB_WEBHOOK_SECRET: "fixture",
      PUBLIC_URL: "https://example.com",
    },
    fetch: async (input, init) => {
      if (input.endsWith("/pulls/12")) {
        return pullResponse();
      }
      if (input.endsWith("/installation")) {
        return Response.json({ id: 1 });
      }
      if (input.endsWith("/access_tokens")) {
        return Response.json({ token: "fixture" });
      }
      if (input.includes(control.failingSha ?? "never-match-fixture")) {
        return new Response("unavailable", { status: 503 });
      }
      if (input.includes("/rules/branches/main?")) {
        return rulesResponse();
      }
      if (input.endsWith("/graphql")) {
        return graphqlResponse(init);
      }
      const sha = /commits\/(?<sha>[a-f\d]{40})\//u.exec(input)?.groups?.sha;
      if (sha !== undefined && control.failingShas.has(sha)) {
        return new Response("unavailable", { status: 503 });
      }
      if (input.includes("/pulls?")) {
        return pullsResponse(sha);
      }
      if (input.includes("/statuses?")) {
        statusReads.push(sha ?? "");
        return statusResponse(sha, input);
      }
      if (input.endsWith("/check-runs")) {
        return await writeResponse(init);
      }
      return new Response("unexpected", { status: 500 });
    },
    log: (event) => {
      logs.push(event);
    },
    now: () => clock.now,
    sleep: (ms) => {
      sleeps.push(ms);
      return Promise.resolve();
    },
    waitUntil: (work) => {
      waiting.push(work);
    },
  };
  let coordinator = new GateCoordinator(store, deps);
  const restart = () => {
    coordinator = new GateCoordinator(store, deps);
    return coordinator;
  };
  const deliver = async (job: GateJob) => {
    await coordinator.receive(job);
    await coordinator.drain();
  };
  const send = async (event: string, payload: Record<string, unknown>) => {
    const body = JSON.stringify({
      repository: { full_name: REPOSITORY },
      ...payload,
    });
    const encoder = new TextEncoder();
    const secret = await crypto.subtle.importKey(
      "raw",
      encoder.encode("fixture"),
      { hash: "SHA-256", name: "HMAC" },
      false,
      ["sign"]
    );
    const signature = Array.from(
      new Uint8Array(
        await crypto.subtle.sign("HMAC", secret, encoder.encode(body))
      ),
      (byte) => byte.toString(16).padStart(2, "0")
    ).join("");
    return await worker.fetch(
      new Request("https://example.com/webhooks/github", {
        body,
        headers: {
          "x-github-event": event,
          "x-hub-signature-256": `sha256=${signature}`,
        },
        method: "POST",
      }),
      {
        ...deps.env,
        FORGE_GATE_COORDINATOR: {
          getByName: (name) => {
            routed.push(name);
            return {
              accept: async (job) => {
                await coordinator.receive(job);
                waiting.push(coordinator.drain(job.sha));
              },
            };
          },
        },
      },
      {
        waitUntil: (work) => {
          waiting.push(work);
        },
      }
    );
  };
  return {
    alarmAt: () => alarmAt,
    clock,
    control,
    coordinator: () => coordinator,
    deliver,
    deps,
    logs,
    mappingBeforeGreen,
    posted,
    restart,
    routed,
    send,
    sleeps,
    statusReads,
    store,
    waiting,
  };
};

export const candidateJob = (): GateJob => ({
  options: {},
  sha: CANDIDATE,
  source: "fixture:candidate",
});
export const holdJob = (): GateJob => ({
  options: { refreshPull: 12 },
  sha: HEAD,
  source: "github:pull_request.labeled",
});

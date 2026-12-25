import { expect } from "bun:test";

import { createForgeAdmissionGitHub } from "../src/admission-github.ts";
import { FORGE_ADMISSION_POLICY } from "../src/forge-admission-policy.ts";
import { admissionObservation } from "./admission-rehearsal-fixtures.ts";
import { textBody } from "./fetch-fixtures.ts";
import { BASE, HEAD } from "./github-fixtures.ts";
import { fixtureRecord, jsonRecord, optionalRecord } from "./json-fixtures.ts";

const response = (body: unknown) =>
  Promise.resolve(
    Response.json(body, {
      headers: { date: "Wed, 09 Dec 2026 18:00:00 GMT" },
    })
  );

export const admissionGitHubFixture = () => {
  const observation = admissionObservation();
  const pull = fixtureRecord(structuredClone(observation.pullRequest));
  const pullBase = fixtureRecord(pull.base);
  const pullHead = fixtureRecord(pull.head);
  fixtureRecord(pullBase.repo).full_name = FORGE_ADMISSION_POLICY.repository;
  fixtureRecord(pullHead.repo).full_name = FORGE_ADMISSION_POLICY.repository;
  const queues: { id: string; pullRequest: { number: number } }[] = [];
  let limits = [1, 1];
  let app = FORGE_ADMISSION_POLICY.forgeAppId;
  let queueEnabled = false;
  let merged = false;
  let terminal = "success";
  let incomplete = false;
  let head = HEAD;
  let heldLabel: string | null = null;
  let closed = false;
  let { review } = observation;
  let mutationResponseLost = false;
  let mutations = 0;
  let candidateHead: unknown = HEAD;
  let candidateBase: unknown = BASE;
  let malformedOwnEntry = false;
  let strict = true;
  let threadRule = true;
  const requests: { url: string; init: RequestInit }[] = [];
  const threadBody = fixtureRecord(structuredClone(observation.threads?.body));
  const threadData = fixtureRecord(threadBody.data);
  const threadRepository = fixtureRecord(threadData.repository);
  const threadPull = fixtureRecord(threadRepository.pullRequest);
  threadRepository.nameWithOwner = FORGE_ADMISSION_POLICY.repository;
  const pullState = () => {
    if (merged) {
      return "MERGED";
    }
    return closed ? "CLOSED" : "OPEN";
  };
  const ownQueueEntry = () => {
    if (malformedOwnEntry) {
      return {};
    }
    return queues.some((entry) => entry.pullRequest.number === 12)
      ? { id: "queued-12" }
      : null;
  };
  const queueBody = () => ({
    data: {
      repository: {
        mergeQueue: queueEnabled
          ? {
              entries: {
                nodes: queues.map((entry) => ({
                  ...entry,
                  baseCommit:
                    candidateBase === null ? null : { oid: candidateBase },
                  headCommit:
                    candidateHead === null ? null : { oid: candidateHead },
                })),
                pageInfo: { hasNextPage: incomplete },
              },
            }
          : null,
        nameWithOwner: FORGE_ADMISSION_POLICY.repository,
        pullRequest: {
          baseRefName: "main",
          baseRefOid: BASE,
          headRefOid: head,
          id: "PR_12",
          isDraft: false,
          labels: {
            nodes: heldLabel === null ? [] : [{ name: heldLabel }],
            pageInfo: { hasNextPage: false },
          },
          mergeCommit: merged ? { oid: BASE } : null,
          mergeQueueEntry: ownQueueEntry(),
          merged,
          number: 12,
          reviewDecision: null,
          reviewThreads: { nodes: [], pageInfo: { hasNextPage: false } },
          state: pullState(),
        },
        ref: { target: { oid: BASE } },
      },
    },
  });
  const fetcher = (url: string, init: RequestInit): Promise<Response> => {
    requests.push({ init, url });
    expect(new Headers(init.headers).get("authorization")).toBe(
      "Bearer fixture-secret"
    );
    expect(init.redirect).toBe("error");
    if (url.endsWith("/graphql")) {
      const body = jsonRecord(textBody(init.body));
      const query = typeof body.query === "string" ? body.query : "";
      const variables = optionalRecord(body.variables);
      const mutationInput = optionalRecord(variables.input);
      if (query.startsWith("mutation")) {
        mutations += 1;
        if (mutationResponseLost) {
          throw new Error("fixture-secret-transport-body");
        }
        return response({
          data: {
            enqueuePullRequest: {
              clientMutationId: mutationInput.clientMutationId,
              mergeQueueEntry: { id: "queued-12" },
            },
          },
        });
      }
      if (query.includes("ForgeAdmissionThreads")) {
        return response(threadBody);
      }
      return response(queueBody());
    }
    if (url.includes("/rules/branches/main")) {
      return response([
        {
          parameters: { required_review_thread_resolution: threadRule },
          type: "pull_request",
        },
        {
          parameters: {
            required_status_checks: [
              { context: "Forge gate", integration_id: app },
            ],
            strict_required_status_checks_policy: strict,
          },
          type: "required_status_checks",
        },
        ...(queueEnabled
          ? [
              {
                parameters: {
                  max_entries_to_build: limits[0],
                  max_entries_to_merge: limits[1],
                },
                type: "merge_queue",
              },
            ]
          : []),
      ]);
    }
    if (url.endsWith("/pulls/12")) {
      return response(pull);
    }
    if (url.endsWith("/branches/main")) {
      return response({ commit: { sha: BASE } });
    }
    if (url.includes("/compare/")) {
      return response({ merge_base_commit: { sha: BASE } });
    }
    if (url.includes("/statuses?")) {
      return response([
        {
          context: "buildkite/forge-check",
          created_at: "2026-12-09T17:59:00Z",
          creator: { id: 157_537_426 },
          state: terminal,
          target_url: "https://example.invalid/build/1",
        },
      ]);
    }
    if (url.includes("/check-runs?")) {
      return response({
        check_runs: [
          {
            app: { id: 6_101_844 },
            completed_at: "2026-12-09T17:59:02Z",
            conclusion: "success",
            details_url: "https://example.invalid/build/1",
            external_id: `status:${url.includes(BASE) ? BASE : HEAD}`,
            head_sha: url.includes(BASE) ? BASE : HEAD,
            id: 901,
            name: "Forge gate",
            status: "completed",
          },
        ],
        total_count: 1,
      });
    }
    if (url.endsWith("/pulls?per_page=100")) {
      return response([pull]);
    }
    throw new Error(`Unexpected fixture URL ${url}`);
  };
  let reviews = 0;
  const readReview = () => {
    reviews += 1;
    return Promise.resolve(review);
  };
  return {
    client: (allowEnqueue = false) =>
      createForgeAdmissionGitHub({
        allowEnqueue,
        fetcher,
        pullRequest: 12,
        readReview,
        token: "fixture-secret",
      }),
    loseMutationResponse: () => {
      mutationResponseLost = true;
    },
    mutations: () => mutations,
    queue: () => {
      queues.push({ id: "queued-12", pullRequest: { number: 12 } });
    },
    queueOther: () => {
      queues.push({ id: "queued-13", pullRequest: { number: 13 } });
    },
    requests,
    reviews: () => reviews,
    setApp: (value: number) => {
      app = value;
    },
    setCandidate: (value: unknown) => {
      candidateHead = value;
    },
    setCandidateBase: (value: unknown) => {
      candidateBase = value;
    },
    setClosed: () => {
      closed = true;
    },
    setHead: (value: string) => {
      head = value;
    },
    setHeld: (label = "forge:hold") => {
      heldLabel = label;
    },
    setIncomplete: () => {
      incomplete = true;
    },
    setLimits: (build: number, merge: number) => {
      limits = [build, merge];
    },
    setMalformedOwnEntry: () => {
      malformedOwnEntry = true;
    },
    setMerged: () => {
      merged = true;
    },
    setQueue: (value: boolean) => {
      queueEnabled = value;
    },
    setReviewUnavailable: () => {
      review = null;
    },
    setStrict: (value: boolean) => {
      strict = value;
    },
    setTerminal: (value: string) => {
      terminal = value;
    },
    setThreadRule: (value: boolean) => {
      threadRule = value;
    },
    setThreadsIncomplete: () => {
      const reviewThreads = fixtureRecord(threadPull.reviewThreads);
      fixtureRecord(reviewThreads.pageInfo).hasNextPage = true;
    },
  };
};

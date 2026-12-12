import type {
  AdmissionObservation,
  AdmissionRehearsalInput,
  AdmissionRehearsalPolicy,
} from "../src/admission-rehearsal-types.ts";
import {
  BASE,
  HEAD,
  pullRequestResponse,
  threadPageResponse,
} from "./github-fixtures.ts";

export const rehearsalPolicy: AdmissionRehearsalPolicy = {
  buildkite: { context: "buildkite/check", creatorId: 71 },
  forgeAppId: 72,
  holdLabel: "forge:hold",
  repository: "example/project",
  trunk: "main",
};

export const admissionObservation = (
  number = 12,
  head = HEAD,
  base = BASE,
  headRef = "lower",
  baseRef = "main"
): AdmissionObservation => {
  const pull = pullRequestResponse({
    base: {
      ref: baseRef,
      repo: { full_name: "example/project", id: 100 },
      sha: base,
    },
    head: {
      ref: headRef,
      repo: { full_name: "example/project", id: 100 },
      sha: head,
    },
    number,
    requested_reviewers: [],
    requested_teams: [],
  });
  const threads = threadPageResponse([]) as {
    data: {
      repository: Record<string, unknown> & {
        pullRequest: Record<string, unknown>;
      };
    };
  };
  Object.assign(threads.data.repository, { nameWithOwner: "example/project" });
  Object.assign(threads.data.repository.pullRequest, {
    baseRefOid: base,
    headRefOid: head,
    number,
    reviewDecision: null,
  });
  return {
    baseTip: base,
    checkRuns: [
      {
        app: { id: 72 },
        completed_at: "2026-12-09T17:59:02Z",
        conclusion: "success",
        details_url: "https://example.invalid/build/1",
        external_id: `status:${head}`,
        head_sha: head,
        id: 901,
        name: "Forge gate",
        status: "completed",
      },
    ],
    headPullRequests: [structuredClone(pull)],
    mergeBase: base,
    observedAt: "2026-12-09T18:00:00Z",
    pullRequest: pull,
    review: {
      base,
      complete: true,
      head,
      independent: true,
      reference: "fixture:independent-review",
      verdict: "passed",
    },
    source: {
      access: "public-unauthenticated-get",
      reference: "fixture:public-reads",
    },
    statuses: [
      {
        context: "buildkite/check",
        created_at: "2026-12-09T17:59:00Z",
        creator: { id: 71, login: "fixture-build-bot" },
        state: "success",
        target_url: "https://example.invalid/build/1",
      },
    ],
    threads: {
      access: "brokered-read-with-writer-grants",
      body: threads,
      observedAt: "2026-12-09T18:00:00Z",
      reference: "fixture:brokered-thread-read",
    },
  };
};

export const rehearsal = (
  observations = [admissionObservation()]
): AdmissionRehearsalInput => ({
  delivery: null,
  paused: false,
  progress: "none",
  schemaVersion: 1,
  subjects: observations.map((o) => ({
    after: structuredClone(o),
    before: structuredClone(o),
    pullRequest: (o.pullRequest as { number: number }).number,
  })),
});

export const rawPull = (o: AdmissionObservation) =>
  o.pullRequest as Record<string, unknown>;
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const firstRecord = (value: unknown, name: string): Record<string, unknown> => {
  const first: unknown = Array.isArray(value) ? value[0] : undefined;
  if (!isRecord(first)) {
    throw new Error(`fixture ${name} capture absent`);
  }
  return first;
};

export const rawCheck = (o: AdmissionObservation) =>
  firstRecord(o.checkRuns, "check run");
export const rawStatus = (o: AdmissionObservation) =>
  firstRecord(o.statuses, "status");
export const threadPull = (o: AdmissionObservation) => {
  if (o.threads === null) {
    throw new Error("fixture thread capture absent");
  }
  return (
    o.threads.body as {
      data: { repository: { pullRequest: Record<string, unknown> } };
    }
  ).data.repository.pullRequest;
};

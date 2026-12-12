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
import { fixtureRecord } from "./json-fixtures.ts";

export const rehearsalPolicy: AdmissionRehearsalPolicy = {
  buildkite: { context: "buildkite/check", creatorId: 71 },
  forgeAppId: 72,
  holdLabel: "forge:hold",
  repository: "example/project",
  trunk: "main",
};

export const fixtureList = (
  value: unknown,
  label = "fixture list"
): unknown[] => {
  if (!Array.isArray(value)) {
    throw new TypeError(`Missing ${label}`);
  }
  return value;
};

export const fixturePush = (value: unknown, entry: unknown): void => {
  if (!Array.isArray(value)) {
    throw new TypeError("Missing fixture list");
  }
  value.push(entry);
};

export const fixtureUnshift = (value: unknown, entry: unknown): void => {
  if (!Array.isArray(value)) {
    throw new TypeError("Missing fixture list");
  }
  value.unshift(entry);
};

const recordProperty = (
  value: unknown,
  property: string
): Record<string, unknown> => fixtureRecord(fixtureRecord(value)[property]);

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
  const threads = fixtureRecord(threadPageResponse([]));
  const repository = recordProperty(
    recordProperty(threads, "data"),
    "repository"
  );
  const threadPullRequest = recordProperty(repository, "pullRequest");
  Object.assign(repository, { nameWithOwner: "example/project" });
  Object.assign(threadPullRequest, {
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
  subjects: observations.map((o) => {
    const { number } = fixtureRecord(o.pullRequest);
    if (typeof number !== "number") {
      throw new TypeError("Missing fixture pull request number");
    }
    return {
      after: structuredClone(o),
      before: structuredClone(o),
      pullRequest: number,
    };
  }),
});

export const rawPull = (o: AdmissionObservation) =>
  fixtureRecord(o.pullRequest);
export const rawCheck = (o: AdmissionObservation) =>
  fixtureRecord(fixtureList(o.checkRuns)[0]);
export const rawStatus = (o: AdmissionObservation) =>
  fixtureRecord(fixtureList(o.statuses)[0]);
export const threadPull = (o: AdmissionObservation) => {
  if (o.threads === null) {
    throw new Error("fixture thread capture absent");
  }
  return recordProperty(
    recordProperty(recordProperty(o.threads.body, "data"), "repository"),
    "pullRequest"
  );
};

import type { StatusPolicy } from "./gate-service/status.ts";

/** Trusted orchestration selects this independently of the proposed source. */
export interface AdmissionRehearsalPolicy {
  repository: string;
  trunk: string;
  holdLabel: string;
  buildkite: StatusPolicy;
  forgeAppId: number;
}

/** The caller authenticates the owner-issued record; JSON does not do so. */
export interface RehearsalReview {
  head: string;
  base: string;
  reference: string;
  independent: boolean;
  complete: boolean;
  verdict: "passed" | "failed" | "unavailable";
}

/** A complete, head/base-bound GraphQL read captured outside the public reader. */
export interface RehearsalThreadCapture {
  reference: string;
  observedAt: string;
  access: "authenticated-read-only" | "brokered-read-with-writer-grants";
  body: unknown;
}

/** Raw responses remain observations, never self-authenticating facts. */
export interface AdmissionObservation {
  observedAt: string;
  source: {
    access:
      | "public-unauthenticated-get"
      | "authenticated-read-only"
      | "brokered-read-with-writer-grants";
    reference: string;
  };
  pullRequest: unknown;
  baseTip: string;
  mergeBase: string;
  statuses: unknown;
  checkRuns: unknown;
  headPullRequests: unknown;
  review: RehearsalReview | null;
  threads: RehearsalThreadCapture | null;
}

export interface AdmissionRehearsalInput {
  schemaVersion: 1;
  paused: boolean;
  /** Lowest layer first; every upper layer must target its predecessor. */
  subjects: {
    pullRequest: number;
    before: AdmissionObservation;
    after: AdmissionObservation;
  }[];
  /** Fixture or externally observed context; no request is issued here. */
  progress:
    | "none"
    | "response-uncertain"
    | "candidate-pending"
    | "candidate-passed";
  delivery: { id: string; head: string; base: string } | null;
}

export interface RehearsalLayer {
  pullRequest: number;
  head: string | null;
  headRef: string | null;
  base: string | null;
  baseRef: string | null;
  eligible: boolean;
  reasons: string[];
  beforeIdentity: string | null;
  afterIdentity: string | null;
  observationWindow: { before: string; after: string };
  observationSources: AdmissionObservation["source"][];
  reviewReferences: string[];
  threadCapture: {
    beforeReference: string | null;
    afterReference: string | null;
    beforeObservedAt: string | null;
    afterObservedAt: string | null;
    access: string[];
    beforeAgeMs: number | null;
    afterDelayMs: number | null;
  };
}

export interface AdmissionRehearsalDecision {
  schemaVersion: 1;
  kind: "forge-admission-rehearsal";
  mode: "read-only";
  mutationCapability: false;
  identity: string;
  disposition:
    | "would-admit-prefix"
    | "blocked"
    | "paused"
    | "reconcile-response"
    | "await-confirmed-merge";
  eligiblePrefix: number[];
  layers: RehearsalLayer[];
  reasons: string[];
  /** Even a successful candidate is not a confirmed GitHub merge. */
  landingConfirmed: false;
}

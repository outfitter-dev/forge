import type {
  AdmissionRehearsalInput,
  AdmissionRehearsalPolicy,
} from "./admission-rehearsal-types.ts";

export interface AdmissionControllerPolicy extends AdmissionRehearsalPolicy {
  pullRequest: number;
  expectedHead: string;
  expectedBase: string;
  maxObservationAgeMs: number;
}

/** Protected storage is serialized across processes and survives worker exits. */
export interface AdmissionAttempt {
  schemaVersion: 1;
  repository: string;
  pullRequest: number;
  head: string;
  base: string;
  requestId: string;
  requestedAt: string;
  phase:
    | "requesting"
    | "unsent"
    | "acknowledged"
    | "queued"
    | "uncertain"
    | "dropped"
    | "landed";
  queueEntryId: string | null;
  mergeCommit: string | null;
  candidateHead: string | null;
}

/** Authenticated, complete provider facts validated by the transport adapter. */
export interface AdmissionQueueReadback {
  pullRequest: number;
  head: string;
  baseRef: string;
  base: string;
  queued: boolean;
  queueEntryId: string | null;
  merged: boolean;
  mergeCommit: string | null;
  candidateHead: string | null;
  candidateBase: string | null;
  terminalChecks: "passed" | "pending" | "failed" | "unavailable";
  admissionRulesSatisfied: boolean;
}

export interface AdmissionAttemptStore {
  read: () => Promise<AdmissionAttempt | null>;
  write: (attempt: AdmissionAttempt) => Promise<void>;
}

export interface AdmissionControllerDependencies {
  now: () => number;
  withLock: <T>(
    subject: string,
    run: (store: AdmissionAttemptStore) => Promise<T>
  ) => Promise<T>;
  control: () => Promise<{ paused: boolean; live: boolean }>;
  observe: () => Promise<AdmissionRehearsalInput>;
  readQueue: () => Promise<AdmissionQueueReadback>;
  enqueue: (request: {
    beforeSend: () => Promise<void>;
    pullRequest: number;
    expectedHeadOid: string;
    expectedBase: string;
    requestId: string;
  }) => Promise<{ requestId: string; queueEntryId: string }>;
}

export interface AdmissionControllerResult {
  disposition:
    | "blocked"
    | "paused"
    | "would-admit"
    | "queued"
    | "reconcile-response"
    | "dropped"
    | "await-terminal-checks"
    | "landed";
  reasons: string[];
  requestId: string | null;
  mergeCommit: string | null;
  landingConfirmed: boolean;
}

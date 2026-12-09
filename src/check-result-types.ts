import type { CheckPlanResult } from "./check-plan-types.ts";
import type { CheckReceipt } from "./check-types.ts";

/** Authenticated provider identity selected outside project code and receipt bytes. */
export interface BuildkiteCheckIdentity {
  organizationId: string;
  pipelineId: string;
  buildId: string;
  jobId: string;
  queueId: string;
  stepKey: string;
  buildSource: "api" | "ui" | "webhook";
  launcherDigest: string;
}

/** A trusted admission picks one eligible attempt for each required check. */
export interface CheckAttempt {
  planIdentity: string;
  checkId: string;
  attemptId: string;
  routeId: string;
  runnerRevision: string;
  provider: BuildkiteCheckIdentity;
  state: "current" | "superseded";
}

/** Collected from authenticated Buildkite records, independently of artifacts. */
export interface BuildkiteCheckJob extends BuildkiteCheckIdentity {
  repository: string;
  commit: string;
  producerIdentity: string;
  native: { os: string; arch: string };
  type: string;
  state: string;
  exitStatus: number | null;
  softFailed: boolean;
  retried: boolean;
  retriedInJobId: string | null;
}

/** Written by the protected launcher; project code cannot publish this record. */
export interface CheckCapture {
  schemaVersion: 1;
  kind: "forge-check-capture";
  planIdentity: string;
  checkId: string;
  attemptId: string;
  routeId: string;
  jobId: string;
  receiptSha256: string;
  requirementsDigest: string;
  runnerExitCode: number;
  provenanceIdentity: string;
  provenanceDigest: string;
  isolationDigest: string;
  toolchainProfileDigest: string;
  runnerRevision: string;
  native: { os: string; arch: string };
  runtime: CheckReceipt["runtime"];
  execution: {
    id: string;
    mode: "fresh";
    startedAt: string;
    finishedAt: string;
  };
}

export interface CheckResultObservation {
  checkId: string;
  attemptId: string;
  /** A local receipt alone supplies no authenticated producer evidence. */
  job: BuildkiteCheckJob | null;
  capture: CheckCapture | null;
  receiptBytes: Uint8Array | null;
}

export type CheckResultState =
  | "passed"
  | "failed"
  | "canceled"
  | "pending"
  | "blocked";

export interface VerifiedCheckResult {
  checkId: string;
  attemptId: string | null;
  routeId: string | null;
  state: CheckResultState;
  evidenceIdentity: string | null;
  reasons: string[];
}

export interface CheckResultVerdict {
  schemaVersion: 1;
  kind: "forge-check-verdict";
  planIdentity: string;
  conclusion: "success" | "failure" | "pending";
  reasons: string[];
  checks: VerifiedCheckResult[];
  /** Superseded results are retained as history and never fill a current result. */
  excluded: { checkId: string; attemptId: string; reason: string }[];
  identity: string;
}

export interface AggregateCheckResultsInput {
  admission: CheckPlanResult;
  attempts: readonly CheckAttempt[];
  observations: readonly CheckResultObservation[];
}

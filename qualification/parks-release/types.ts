/** Who must act next. A person is named only for authority or a tradeoff, never for a missing fact. */
export type TrialOwner =
  | "forge"
  | "parks-engineering"
  | "hold-owner"
  | "release-owner";

export type TrialStage = "admit" | "qualify" | "deliver";

export type TrialOutcome =
  | "advance"
  | "wait"
  | "repair"
  | "stop"
  | "reconcile"
  | "done";

export interface TrialDecision {
  stage: TrialStage;
  outcome: TrialOutcome;
  /** The one next action, in words an operator can act on. */
  action: string;
  owner: TrialOwner;
  reasons: string[];
  /** Every rehearsal decision is read-only; this is never true. */
  wrote: false;
}

export type Bump = "patch" | "minor" | "major";

/** Local to this trial. Proposed, not adopted: no standing grant exists. */
export interface TrialPolicy {
  repository: string;
  packages: string[];
  channel: string;
  versionPrAuthor: string;
  holdLabel: string;
  automaticBumps: Bump[];
  /** Paths whose changes ship in the package and therefore need a changeset. */
  packageInputs: string[];
  /** Paths whose changes alter release machinery and need their own qualification. */
  releaseMachinery: string[];
  requiredCi: string[];
  /** Whether the release owner has granted automatic delivery for this channel. */
  grant: boolean;
}

export type CheckState = "passed" | "failed" | "pending" | "missing";

export interface SourcePullRequest {
  number: number;
  files: string[];
  changesets: string[];
}

/** product-owned bun.lock comparison, see lockfile.ts. */
export type LockfileResult =
  | { result: "version-only" }
  | { result: "changed"; detail: string }
  | { result: "unknown-format"; detail: string };

export interface CandidateObservation {
  eventId: string;
  versionPr: {
    number: number;
    author: string;
    headSha: string;
    baseSha: string;
    labels: string[];
    /** The commit main received when the PR merged, or null while open. */
    mergedSha: string | null;
  };
  mainTip: string;
  previousRelease: { version: string; sha: string };
  version: string;
  changesets: { path: string; bump: Bump }[];
  sourcePullRequests: SourcePullRequest[];
  /** Forge's generated-diff diagnostics for the version PR. */
  diffDiagnostics: string[];
  lockfile: LockfileResult;
  /** CI keyed by the exact commit it ran on. */
  ci: Record<string, Record<string, CheckState>>;
  /** Packed consumer check keyed by commit, with the archive digest it tested. */
  consumer: Record<string, { state: CheckState; integrity: string | null }>;
  /** Files changed on main after the merged version commit, when main moved. */
  movedFiles: string[] | null;
}

export type RegistryState =
  | { state: "absent" }
  | { state: "published"; integrity: string }
  /** Some packages of a coordinated set are published and others are not. */
  | { state: "partial"; missing: string[] }
  | { state: "unavailable" };

export interface DeliveryAttempt {
  version: string;
  sourceSha: string;
  integrity: string;
  status: "dispatched" | "succeeded" | "failed" | "uncertain";
}

/** Durable state Forge would keep across jobs and restarts. */
export interface TrialLedger {
  seenEvents: string[];
  /** Release identity (package@version) pending per package and channel. */
  pending: Record<string, string>;
  attempts: DeliveryAttempt[];
}

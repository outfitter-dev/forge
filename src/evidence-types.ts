export const VERIFICATION_GATES = ["lint", "test", "build"] as const;
export const VERIFICATION_TIERS = [
  "static",
  "behavioral",
  "adversarial",
] as const;
export const REQUIRED_VERIFICATION_LANES = [
  "pull_request",
  "merge_group",
  "scheduled",
] as const;
export const VERIFICATION_LANES = [
  ...REQUIRED_VERIFICATION_LANES,
  "advisory",
] as const;
export const GATE_NAMES = [
  ...VERIFICATION_GATES,
  "agent-review",
  "human-review",
  "mergeability",
] as const;

export type VerificationGate = (typeof VERIFICATION_GATES)[number];
export type VerificationTier = (typeof VERIFICATION_TIERS)[number];
export type RequiredVerificationLane =
  (typeof REQUIRED_VERIFICATION_LANES)[number];
export type VerificationLane = (typeof VERIFICATION_LANES)[number];
export type GateName = (typeof GATE_NAMES)[number];
export type AgentProvider = "self-hosted" | "devin";

export interface Revision {
  repository: string;
  headSha: string;
  baseSha: string;
}

export interface PullRequestSubject extends Revision {
  kind: "pull_request";
  id: number;
}

export interface MergeGroupSubject extends Revision {
  kind: "merge_group";
}

export type Subject = PullRequestSubject | MergeGroupSubject;

/** Comparisons validate claims; a trusted collector must authenticate producers. */
export interface ProducerPolicy {
  producer: string;
  runtimeFingerprint: string;
}

export interface Provenance extends ProducerPolicy {
  runId: string;
}

export interface AgentPolicy extends ProducerPolicy {
  provider: AgentProvider;
}

/** Policy fields whose meaning is the same in every schema version. */
export interface EvidencePolicyBase {
  repository: string;
  collector: ProducerPolicy;
  verification: ProducerPolicy;
}

/** Schema version 1: every listed provider must supply a passing review. */
export interface EvidencePolicy extends EvidencePolicyBase {
  schemaVersion: 1;
  requiredAgentProviders: AgentPolicy[];
}

/** Fixed review guidance identity. A digest in a receipt is a compared claim. */
export interface ReviewInstructions {
  id: string;
  digest: string;
}

/** An eligible reviewer and the expected issuer of its receipts. Not a requirement. */
export type ReviewerPolicy = ProducerPolicy & { reviewer: string } & (
    | { rung: "hosted"; waitSeconds: number }
    | { rung: "local" }
  );

export interface FindingSourceAuthority {
  policyRevision: string;
  policyDigest: string;
  reviewers: string[];
  sourceAccounts: { reviewer: string; accountId: number; actorType: "Bot" }[];
}

export interface AgentReviewPolicy {
  /** Configured reporters may resolve native threads, independently of review eligibility. */
  findingSources?: FindingSourceAuthority;
  reviewers: ReviewerPolicy[];
  /** Trusted fixed guidance a local reviewer may be launched with. */
  instructions: ReviewInstructions[];
  /** Expected issuer of a ladder exhaustion attestation. */
  ladder: ProducerPolicy;
}

export interface TieredCheckPolicyRule {
  id: string;
  tier: VerificationTier;
  requiredOn: RequiredVerificationLane[];
  minRuns?: number;
  minMutationScore?: number;
  requireSeed?: boolean;
  requireHermetic?: boolean;
}

export interface VerificationTierPolicy {
  checks: TieredCheckPolicyRule[];
}

/** Schema version 2: any acceptable reviewer may supply the clean review. */
export interface EvidencePolicyV2 extends EvidencePolicyBase {
  schemaVersion: 2;
  agentReview: AgentReviewPolicy;
  verificationTiers?: VerificationTierPolicy;
}

export interface CheckSandboxContext {
  mode: "hermetic" | "inherited";
  scrubbedEnv: boolean;
  isolatedTempRoot: boolean;
  envKeysDigest: string | null;
}

export interface AdversarialCheckMetadata {
  seed?: string;
  runs?: number;
  mutationScore?: number;
  mutantsKilled?: number;
  mutantsTotal?: number;
}

export interface TieredCheckEvidence {
  id: string;
  tier: VerificationTier;
  subject: Subject;
  provenance: Provenance;
  state: CheckState;
  durationMs?: number;
  sandbox?: CheckSandboxContext;
  adversarial?: AdversarialCheckMetadata;
}

export type CheckState =
  | "passed"
  | "pending"
  | "failed"
  | "canceled"
  | "skipped"
  | "incomplete"
  | "unknown";

export interface CheckEvidence {
  name: VerificationGate;
  subject: Subject;
  provenance: Provenance;
  state: CheckState;
}

export interface AgentReviewEvidence {
  provider: AgentProvider;
  subject: PullRequestSubject;
  provenance: Provenance;
  state: "completed" | "pending" | "failed" | "canceled" | "unavailable";
  complete: boolean;
  verdict: "passed" | "failed" | "unknown";
  blockingFindings: number | null;
}

export interface HumanReviewEvidence {
  reviewer: string;
  subject: PullRequestSubject | null;
  state:
    | "approved"
    | "changes_requested"
    | "dismissed"
    | "commented"
    | "pending";
}

/**
 * One started general-review attempt. Launch, context, model, harness, and
 * instructions are attested claims; this shape cannot prove any of them.
 */
export interface AgentReviewAttempt {
  kind: "general-review";
  attemptId: string;
  rung: ReviewerPolicy["rung"];
  reviewer: string;
  subject: PullRequestSubject;
  provenance: Provenance;
  model: string | null;
  harness: string | null;
  instructions: ReviewInstructions | null;
  launch: "separate-invocation" | "author-subagent" | "unknown";
  context: "none" | "inherited" | "unknown";
  /** Whole-second UTC start of the trusted observation window; polls keep it. */
  startedAt: string;
  deadlineAt: string | null;
  observedAt: string;
  state: AgentReviewEvidence["state"];
  unavailableReason: "rate-limit" | "error" | "timeout" | "unknown" | null;
  complete: boolean;
  verdict: AgentReviewEvidence["verdict"];
  /** Ledger finding IDs this attempt reported; `null` means unknown, not none. */
  findingIds: string[] | null;
  nativeRef: string | null;
}

/** Accepted resolution mechanisms, each checked against its own authority. */
export type FindingResolution =
  | {
      kind: "configured-native";
      provenance: Provenance;
      nativeRef: string;
      policyRevision: string;
      policyDigest: string;
    }
  | {
      /** Provider-native resolution a trusted collector observed for a hosted reviewer. */
      kind: "native";
      provenance: Provenance;
      nativeRef: string;
    }
  | {
      /** An independent complete follow-up review that explicitly addressed the entry. */
      kind: "follow-up-review";
      subject: PullRequestSubject;
      attemptId: string;
      disposition: "fixed" | "dismissed";
      provenance: Provenance;
      nativeRef: string;
    };

/**
 * A reported blocker, identified by reviewer and that reviewer's native ID.
 * `adverse-review` is a failed verdict whose details were not available.
 */
export interface ReviewFinding {
  /** Stable source identity recorded at the first accepted configured observation. */
  reportingSource?: { accountId: number; actorType: "Bot" };
  kind: "finding" | "adverse-review";
  reviewer: string;
  id: string;
  /** The attempt that first reported it; that attempt can never resolve it. */
  attemptId: string;
  nativeRef: string;
  resolution: FindingResolution | null;
}

/**
 * Persisted for the PR across attempts and revisions; absence is not resolution.
 * `recorded` is the trusted collector's completeness attestation, not proof.
 */
export interface FindingCoverage {
  /** Missing on historical scoped ledgers, which retain entries but supply no current completeness. */
  subject?: PullRequestSubject;
  provenance?: Provenance;
  /** Exact legacy Codex origins freshly attributed through the installed collector and current service observation. */
  legacySources?: LegacyFindingSourceBinding[];
  policyRevision: string;
  policyDigest: string;
  sourceAccounts: { reviewer: string; accountId: number; actorType: "Bot" }[];
  references: string[];
}

export interface LegacyFindingSourceBinding {
  kind: ReviewFinding["kind"];
  reviewer: string;
  id: string;
  attemptId: string;
  nativeRef: string;
  reportingSource: NonNullable<ReviewFinding["reportingSource"]>;
}

export interface ReviewFindingLedger {
  /** Scope of this collection. Historical completeness never substitutes for a current read. */
  coverage?: FindingCoverage;
  recorded: boolean;
  findings: ReviewFinding[];
}

/** The ladder runner's revision-bound claim about its own run. */
export interface ReviewLadder {
  subject: PullRequestSubject;
  provenance: Provenance;
  exhausted: boolean;
}

export interface PullRequestEvidenceOf<Review> {
  subject: PullRequestSubject;
  provenance: Provenance;
  checks: CheckEvidence[];
  agentReviews: Review[];
  assignments: { recorded: boolean; requiredReviewers: string[] };
  humanReviews: HumanReviewEvidence[];
  open: boolean | null;
  draft: boolean | null;
  mergeable: boolean | null;
  mergeAuthorized: boolean | null;
  unresolvedThreads: number | null;
}

export type PullRequestEvidence = PullRequestEvidenceOf<AgentReviewEvidence>;

export interface PullRequestEvidenceV2 extends PullRequestEvidenceOf<AgentReviewAttempt> {
  /** Explicit targeted follow-ups may resolve scoped adverse entries without satisfying the clean-review requirement. */
  resolutionReviews?: AgentReviewAttempt[];
  /** Optional typed check evidence across static, behavioral, and adversarial/deep tiers. */
  tieredChecks?: TieredCheckEvidence[];
  reviewFindings: ReviewFindingLedger;
  reviewLadder: ReviewLadder | null;
}

export interface ModelAssessment {
  verdict: "pass" | "block";
  explanation: string;
}

interface FactsBase<Version> {
  schemaVersion: Version;
  modelAssessment?: ModelAssessment;
}

export interface PullRequestFactsOf<Version, Pr> extends FactsBase<Version> {
  event: "pull_request";
  pullRequest: Pr;
}

export interface MergeGroupFactsOf<Version, Pr> extends FactsBase<Version> {
  event: "merge_group";
  candidate: {
    subject: MergeGroupSubject;
    provenance: Provenance;
    checks: CheckEvidence[];
    tieredChecks?: TieredCheckEvidence[];
  };
  /** Authoritative current membership, independently bound from saved admissions. */
  members: PullRequestSubject[];
  admissions: Pr[];
}

export type EvidenceFactsOf<Version, Pr> =
  | PullRequestFactsOf<Version, Pr>
  | MergeGroupFactsOf<Version, Pr>;

export type PullRequestFacts = PullRequestFactsOf<1, PullRequestEvidence>;
export type MergeGroupFacts = MergeGroupFactsOf<1, PullRequestEvidence>;
export type EvidenceFacts = PullRequestFacts | MergeGroupFacts;
export interface EvidenceInput {
  facts: EvidenceFacts;
  policy: EvidencePolicy;
}

export type PullRequestFactsV2 = PullRequestFactsOf<2, PullRequestEvidenceV2>;
export type MergeGroupFactsV2 = MergeGroupFactsOf<2, PullRequestEvidenceV2>;
export type EvidenceFactsV2 = PullRequestFactsV2 | MergeGroupFactsV2;
/** Facts and policy always share one schema version. */
export interface EvidenceInputV2 {
  facts: EvidenceFactsV2;
  policy: EvidencePolicyV2;
}

export interface ValidationIssue {
  path: string;
  message: string;
}

export type ValidationResult =
  | { valid: true; input: EvidenceInput | EvidenceInputV2 }
  | { valid: false; issues: ValidationIssue[] };

export type ReasonCode =
  | "repository-mismatch"
  | "subject-mismatch"
  | "producer-mismatch"
  | "runtime-mismatch"
  | "missing-evidence"
  | "duplicate-evidence"
  | "check-not-passed"
  | "tier-mismatch"
  | "threshold-not-met"
  | "sandbox-not-hermetic"
  | "review-incomplete"
  | "blocking-findings"
  | "findings-unknown"
  | "reviewer-not-acceptable"
  | "review-unavailable"
  | "review-pending"
  | "review-not-independent"
  | "instructions-untrusted"
  | "deadline-mismatch"
  | "ladder-exhausted"
  | "assignments-unknown"
  | "approval-required"
  | "changes-requested"
  | "landing-blocked"
  | "membership-mismatch"
  | "gate-blocked";

export interface GateReason {
  code: ReasonCode;
  path: string;
  message: string;
}

export interface GateDecision {
  name: GateName;
  conclusion: "success" | "failure";
  reasons: GateReason[];
}

/** Why one PR's agent review stands where it does. The gate stays authoritative. */
export interface AgentReviewOutcome {
  pullRequest: number;
  /**
   * `needs_human` is ladder exhaustion needing a disposition from outside the
   * ladder. It is a failure a caller can route, not proof only a human can act.
   */
  disposition: "satisfied" | "blocked" | "needs_human";
  /** Attempt IDs that meet every acceptable-review requirement. */
  satisfiedBy: string[];
}

interface Evaluated {
  status: "evaluated";
  eligible: boolean;
  gates: GateDecision[];
  modelAssessment: {
    authority: "advisory";
    assessment: ModelAssessment | null;
  };
}

export interface TieredCheckOutcome {
  id: string;
  tier: VerificationTier;
  lane: VerificationLane;
  pullRequest?: number;
  required: boolean;
  conclusion:
    | "success"
    | "failure"
    | "advisory-pass"
    | "advisory-fail"
    | "not-required";
  reasons: GateReason[];
}

export type EvaluationResult =
  | {
      status: "invalid";
      eligible: false;
      issues: ValidationIssue[];
    }
  | (Evaluated & {
      schemaVersion: 1;
      /** Detached snapshot of the exact normalized evidence and policy evaluated. */
      input: EvidenceInput;
    })
  | (Evaluated & {
      schemaVersion: 2;
      input: EvidenceInputV2;
      /** One entry per evaluated PR, in input order. */
      agentReview: AgentReviewOutcome[];
      /** Present when `policy.verificationTiers` is configured. */
      tieredVerification?: TieredCheckOutcome[];
    });

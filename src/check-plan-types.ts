import type { CheckRequirements } from "./check-types.ts";

export interface CheckPlanSubject {
  repository: string;
  head: string;
  base: string;
  kind: "pull-request" | "merge-candidate";
}

/** Supplied by trusted adoption policy, independently of the proposed checkout. */
export interface CheckPlanProfile {
  schemaVersion: 1;
  repository: string;
  revision: string;
  requiredChecks: string[];
  legacyRequirements: CheckRequirements;
  routes: {
    id: string;
    capabilities: CheckRequirements;
    toolchainPins: { bun: string };
    provenanceIdentity: string;
    isolationDigest: string;
    provenanceDigest: string;
  }[];
}

/** The trusted caller authenticates owner approval before constructing this input. */
export interface VerifiedCheckPlanApproval extends CheckPlanSubject {
  proposedConfigDigest: string;
  policyDigest: string;
}

export interface PlannedCheck {
  readonly id: string;
  readonly command: readonly string[];
  readonly commandDigest: string;
  readonly requirements: Readonly<{
    os: CheckRequirements["os"];
    arch: CheckRequirements["arch"];
    toolchains: readonly string[];
  }>;
  readonly requirementsDigest: string;
  readonly routes: readonly Readonly<{
    id: string;
    toolchainPins: Readonly<{ bun: string }>;
    toolchainProfileDigest: string;
    provenanceIdentity: string;
    isolationDigest: string;
    provenanceDigest: string;
  }>[];
}

export interface AdmittedCheckPlan extends Readonly<CheckPlanSubject> {
  readonly schemaVersion: 1;
  readonly kind: "pull-request" | "merge-candidate";
  readonly configDigest: string;
  readonly proposedConfigDigest: string;
  readonly trustedConfigDigest: string;
  readonly policyDigest: string;
  readonly policyRevision: string;
  readonly identity: string;
  readonly checks: readonly PlannedCheck[];
}

export interface CheckPlanResult {
  readonly status: "ready" | "policy-change-needed" | "unavailable";
  readonly changedChecks: readonly string[];
  readonly unavailableChecks: readonly string[];
  readonly plan: AdmittedCheckPlan;
}

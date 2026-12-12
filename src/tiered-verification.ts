import {
  bindingProblems,
  provenanceProblems,
  reason,
} from "./evidence-gates.ts";
import type {
  GateReason,
  ProducerPolicy,
  Subject,
  TieredCheckEvidence,
  TieredCheckOutcome,
  TieredCheckPolicyRule,
  ValidationIssue,
  VerificationGate,
  VerificationLane,
  VerificationTier,
  VerificationTierPolicy,
} from "./evidence-types.ts";
import { VERIFICATION_LANES } from "./evidence-types.ts";
import {
  choice,
  InvalidEvidenceError,
  isLiteralTrue,
  object,
  producer,
  subject as validateSubject,
  text,
} from "./evidence-validation-primitives.ts";
import {
  validateTieredChecks,
  validateVerificationTierPolicy,
} from "./validate-tiered-verification.ts";

export const gateForTier = (tier: VerificationTier): VerificationGate =>
  tier === "static" ? "lint" : "test";

const adversarialProblems = (
  rule: TieredCheckPolicyRule,
  check: TieredCheckEvidence,
  location: string
): GateReason[] => {
  const problems: GateReason[] = [];
  const seed = check.adversarial?.seed;
  if (
    rule.requireSeed === true &&
    (typeof seed !== "string" || seed.trim().length === 0)
  ) {
    problems.push(
      reason(
        "threshold-not-met",
        `${location}.adversarial.seed`,
        `${rule.id} requires a deterministic seed`
      )
    );
  }
  const runs = check.adversarial?.runs;
  if (
    rule.minRuns !== undefined &&
    (!Number.isSafeInteger(runs) ||
      !Number.isSafeInteger(rule.minRuns) ||
      (runs ?? -1) < rule.minRuns)
  ) {
    problems.push(
      reason(
        "threshold-not-met",
        `${location}.adversarial.runs`,
        `${rule.id} requires at least ${rule.minRuns} runs`
      )
    );
  }
  const score = check.adversarial?.mutationScore;
  if (
    rule.minMutationScore !== undefined &&
    (typeof score !== "number" ||
      !Number.isFinite(score) ||
      !Number.isFinite(rule.minMutationScore) ||
      score < rule.minMutationScore)
  ) {
    problems.push(
      reason(
        "threshold-not-met",
        `${location}.adversarial.mutationScore`,
        `${rule.id} requires mutationScore >= ${rule.minMutationScore}`
      )
    );
  }
  return problems;
};

const ruleProblems = (
  rule: TieredCheckPolicyRule,
  check: TieredCheckEvidence,
  subject: Subject,
  verificationProducer: ProducerPolicy,
  location: string
): GateReason[] => {
  const problems: GateReason[] = [];
  if (check.tier !== rule.tier) {
    problems.push(
      reason(
        "tier-mismatch",
        `${location}.tier`,
        `${rule.id} expected tier ${rule.tier}; observed ${check.tier}`
      )
    );
  }
  problems.push(
    ...bindingProblems(check.subject, subject, `${location}.subject`),
    ...provenanceProblems(
      check.provenance,
      verificationProducer,
      `${location}.provenance`
    )
  );
  if (check.state !== "passed") {
    problems.push(
      reason(
        "check-not-passed",
        `${location}.state`,
        `${rule.id} is ${check.state}`
      )
    );
  }
  problems.push(...adversarialProblems(rule, check, location));
  if (
    rule.requireHermetic === true &&
    (check.sandbox?.mode !== "hermetic" ||
      !isLiteralTrue(check.sandbox.scrubbedEnv) ||
      !isLiteralTrue(check.sandbox.isolatedTempRoot) ||
      check.sandbox.envKeysDigest === null)
  ) {
    problems.push(
      reason(
        "sandbox-not-hermetic",
        `${location}.sandbox`,
        `${rule.id} requires a hermetic sandbox with scrubbed env, isolated temp root, and envKeysDigest`
      )
    );
  }
  return problems;
};

export interface EvaluateTieredChecksInput {
  checks: TieredCheckEvidence[];
  subject: Subject;
  policy: VerificationTierPolicy;
  verificationProducer: ProducerPolicy;
  lane: VerificationLane;
  path: string;
}

export interface TieredChecksValidatedEvaluation {
  status: "evaluated";
  eligible: boolean;
  outcomes: TieredCheckOutcome[];
  blockingByGate: Record<VerificationGate, GateReason[]>;
}

export type TieredChecksEvaluation =
  | {
      status: "invalid";
      eligible: false;
      issues: ValidationIssue[];
    }
  | TieredChecksValidatedEvaluation;

const validatedTieredInput = (
  value: unknown
): value is EvaluateTieredChecksInput => {
  const root = object(value, "tieredInput", [
    "checks",
    "subject",
    "policy",
    "verificationProducer",
    "lane",
    "path",
  ]);
  validateTieredChecks(root.checks, "tieredInput.checks");
  validateSubject(root.subject, "tieredInput.subject");
  validateVerificationTierPolicy(root.policy, "tieredInput.policy");
  producer(root.verificationProducer, "tieredInput.verificationProducer");
  choice(root.lane, "tieredInput.lane", VERIFICATION_LANES);
  text(root.path, "tieredInput.path");
  return true;
};

/** Internal helper for callers that already ran `validateEvidenceInput`. */
export const evaluateTieredChecksValidated = ({
  checks,
  subject,
  policy,
  verificationProducer,
  lane,
  path,
  collectionReasons = [],
  pullRequest,
}: EvaluateTieredChecksInput & {
  collectionReasons?: GateReason[];
  pullRequest?: number;
}): TieredChecksValidatedEvaluation => {
  const outcomes: TieredCheckOutcome[] = [];
  const blockingByGate: Record<VerificationGate, GateReason[]> = {
    build: [],
    lint: [],
    test: [],
  };

  for (const rule of policy.checks) {
    const required = lane !== "advisory" && rule.requiredOn.includes(lane);
    const prTag = pullRequest === undefined ? {} : { pullRequest };
    const matches = checks.filter((check) => check.id === rule.id);
    if (matches.length === 0) {
      if (!required) {
        outcomes.push({
          ...prTag,
          conclusion: "not-required",
          id: rule.id,
          lane,
          reasons: [],
          required: false,
          tier: rule.tier,
        });
        continue;
      }
      const missing = [
        ...collectionReasons,
        reason(
          "missing-evidence",
          path,
          `${rule.id} (${rule.tier}) requires exactly one collected result on ${lane}`
        ),
      ];
      blockingByGate[gateForTier(rule.tier)].push(...missing);
      outcomes.push({
        ...prTag,
        conclusion: "failure",
        id: rule.id,
        lane,
        reasons: missing,
        required: true,
        tier: rule.tier,
      });
      continue;
    }

    if (matches.length > 1) {
      const duplicate = [
        ...collectionReasons,
        reason(
          "duplicate-evidence",
          path,
          `${rule.id} (${rule.tier}) received multiple results`
        ),
      ];
      if (required) {
        blockingByGate[gateForTier(rule.tier)].push(...duplicate);
      }
      outcomes.push({
        ...prTag,
        conclusion: required ? "failure" : "advisory-fail",
        id: rule.id,
        lane,
        reasons: duplicate,
        required,
        tier: rule.tier,
      });
      continue;
    }

    const [match] = matches;
    if (!match) {
      continue;
    }
    const location = `${path}[${checks.indexOf(match)}]`;
    const reasons = [
      ...collectionReasons,
      ...ruleProblems(rule, match, subject, verificationProducer, location),
    ];
    if (required) {
      blockingByGate[gateForTier(rule.tier)].push(...reasons);
      outcomes.push({
        ...prTag,
        conclusion: reasons.length === 0 ? "success" : "failure",
        id: rule.id,
        lane,
        reasons,
        required: true,
        tier: rule.tier,
      });
    } else {
      outcomes.push({
        ...prTag,
        conclusion: reasons.length === 0 ? "advisory-pass" : "advisory-fail",
        id: rule.id,
        lane,
        reasons,
        required: false,
        tier: rule.tier,
      });
    }
  }

  return {
    blockingByGate,
    eligible:
      blockingByGate.lint.length === 0 &&
      blockingByGate.test.length === 0 &&
      blockingByGate.build.length === 0,
    outcomes,
    status: "evaluated",
  };
};

/**
 * Pure lane-aware evaluation of typed verification checks across static,
 * behavioral, and adversarial/deep tiers. Always validates inputs at the
 * boundary before evaluating; missing or invalid required evidence fails closed.
 */
export const evaluateTieredChecks = (
  input: unknown
): TieredChecksEvaluation => {
  try {
    const cloned: unknown = structuredClone(input);
    if (!validatedTieredInput(cloned)) {
      return {
        eligible: false,
        issues: [{ message: "expected validated input", path: "input" }],
        status: "invalid",
      };
    }
    return evaluateTieredChecksValidated(cloned);
  } catch (error) {
    if (error instanceof InvalidEvidenceError) {
      return { eligible: false, issues: [error.issue], status: "invalid" };
    }
    if (error instanceof Error && error.name === "DataCloneError") {
      return {
        eligible: false,
        issues: [{ message: "expected cloneable JSON input", path: "input" }],
        status: "invalid",
      };
    }
    throw error;
  }
};

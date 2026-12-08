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
  VerificationGate,
  VerificationLane,
  VerificationTier,
  VerificationTierPolicy,
} from "./evidence-types.ts";

export const gateForTier = (tier: VerificationTier): VerificationGate =>
  tier === "static" ? "lint" : "test";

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
  if (rule.requireSeed && !check.adversarial?.seed) {
    problems.push(
      reason(
        "threshold-not-met",
        `${location}.adversarial.seed`,
        `${rule.id} requires a deterministic seed`
      )
    );
  }
  if (
    rule.minRuns !== undefined &&
    (check.adversarial?.runs === undefined ||
      check.adversarial.runs < rule.minRuns)
  ) {
    problems.push(
      reason(
        "threshold-not-met",
        `${location}.adversarial.runs`,
        `${rule.id} requires at least ${rule.minRuns} runs`
      )
    );
  }
  if (
    rule.minMutationScore !== undefined &&
    (check.adversarial?.mutationScore === undefined ||
      check.adversarial.mutationScore < rule.minMutationScore)
  ) {
    problems.push(
      reason(
        "threshold-not-met",
        `${location}.adversarial.mutationScore`,
        `${rule.id} requires mutationScore >= ${rule.minMutationScore}`
      )
    );
  }
  if (
    rule.requireHermetic &&
    (check.sandbox?.mode !== "hermetic" ||
      !check.sandbox.scrubbedEnv ||
      !check.sandbox.isolatedTempRoot)
  ) {
    problems.push(
      reason(
        "sandbox-not-hermetic",
        `${location}.sandbox`,
        `${rule.id} requires a hermetic sandbox with scrubbed env and isolated temp root`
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

export interface TieredChecksEvaluation {
  eligible: boolean;
  outcomes: TieredCheckOutcome[];
  blockingByGate: Record<VerificationGate, GateReason[]>;
}

/**
 * Pure lane-aware evaluation of typed verification checks across static,
 * behavioral, and adversarial/deep tiers. Required checks fail closed; checks
 * outside the evaluated lane remain visible without blocking eligibility.
 */
export const evaluateTieredChecks = ({
  checks,
  subject,
  policy,
  verificationProducer,
  lane,
  path,
}: EvaluateTieredChecksInput): TieredChecksEvaluation => {
  const outcomes: TieredCheckOutcome[] = [];
  const blockingByGate: Record<VerificationGate, GateReason[]> = {
    build: [],
    lint: [],
    test: [],
  };

  for (const rule of policy.checks) {
    const required = rule.requiredOn.includes(lane);
    const matches = checks.filter((check) => check.id === rule.id);
    if (matches.length === 0) {
      if (!required) {
        outcomes.push({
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
        reason(
          "missing-evidence",
          path,
          `${rule.id} (${rule.tier}) requires exactly one collected result on ${lane}`
        ),
      ];
      blockingByGate[gateForTier(rule.tier)].push(...missing);
      outcomes.push({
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
    const reasons = ruleProblems(
      rule,
      match,
      subject,
      verificationProducer,
      location
    );
    if (required) {
      blockingByGate[gateForTier(rule.tier)].push(...reasons);
      outcomes.push({
        conclusion: reasons.length === 0 ? "success" : "failure",
        id: rule.id,
        lane,
        reasons,
        required: true,
        tier: rule.tier,
      });
    } else {
      outcomes.push({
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
  };
};

import { evaluateAgentReview } from "./agent-review-gate.ts";
import type { AgentReviewGate, Problems } from "./evidence-gates.ts";
import {
  agentProblems,
  bindingProblems,
  collectionProblems,
  evaluatePullRequest,
  reason,
  verificationProblems,
} from "./evidence-gates.ts";
import type {
  AgentReviewOutcome,
  EvaluationResult,
  EvidenceFactsOf,
  EvidenceInput,
  EvidenceInputV2,
  EvidencePolicyBase,
  GateDecision,
  PullRequestEvidenceOf,
  TieredCheckOutcome,
} from "./evidence-types.ts";
import { GATE_NAMES, VERIFICATION_GATES } from "./evidence-types.ts";
import { evaluateTieredChecksValidated } from "./tiered-verification.ts";
import { validateEvidenceInput } from "./validate-evidence.ts";

/** Every gate except agent review means the same in each schema version. */
const decide = <Pr extends PullRequestEvidenceOf<unknown>>(
  normalized: EvidenceFactsOf<unknown, Pr>,
  requirements: EvidencePolicyBase,
  agentReview: AgentReviewGate<Pr>
): Problems => {
  const problems: Problems = {
    "agent-review": [],
    build: [],
    "human-review": [],
    lint: [],
    mergeability: [],
    test: [],
  };
  if (normalized.event === "pull_request") {
    evaluatePullRequest(
      normalized.pullRequest,
      requirements,
      "facts.pullRequest",
      problems,
      false,
      agentReview
    );
  } else {
    const common = collectionProblems(
      normalized.candidate.subject,
      normalized.candidate.provenance,
      requirements,
      "facts.candidate"
    );
    for (const name of GATE_NAMES) {
      problems[name].push(...common);
    }
    for (const name of VERIFICATION_GATES) {
      problems[name].push(
        ...verificationProblems(
          normalized.candidate.checks,
          normalized.candidate.subject,
          name,
          requirements,
          "facts.candidate.checks"
        )
      );
    }
    const ids = normalized.members.map((member) => member.id);
    const admissions = normalized.admissions.map((pr) => pr.subject.id);
    const membershipMatches =
      ids.length > 0 &&
      new Set(ids).size === ids.length &&
      new Set(admissions).size === admissions.length &&
      ids.length === admissions.length &&
      ids.every((id) => admissions.includes(id));
    if (!membershipMatches) {
      for (const name of [
        "agent-review",
        "human-review",
        "mergeability",
      ] as const) {
        problems[name].push(
          reason(
            "membership-mismatch",
            "facts.members",
            "candidate requires exact, nonempty, unique member admissions"
          )
        );
      }
    }
    for (const [index, pr] of normalized.admissions.entries()) {
      const path = `facts.admissions[${index}]`;
      const member = normalized.members.find(
        (item) => item.id === pr.subject.id
      );
      if (member) {
        const binding = bindingProblems(pr.subject, member, `${path}.subject`);
        for (const name of [
          "agent-review",
          "human-review",
          "mergeability",
        ] as const) {
          problems[name].push(...binding);
        }
      }
      evaluatePullRequest(pr, requirements, path, problems, true, agentReview);
    }
  }
  for (const name of GATE_NAMES) {
    if (name !== "mergeability" && problems[name].length > 0) {
      problems.mergeability.push(
        reason("gate-blocked", `gates.${name}`, `${name} gate has not passed`)
      );
    }
  }
  return problems;
};

const decisions = (problems: Problems): GateDecision[] =>
  GATE_NAMES.map((name) => ({
    conclusion: problems[name].length ? "failure" : "success",
    name,
    reasons: problems[name],
  }));

const isV2 = (
  input: EvidenceInput | EvidenceInputV2
): input is EvidenceInputV2 => input.policy.schemaVersion === 2;

const evaluatePolicyTiers = (
  input: EvidenceInputV2,
  problems: Problems
): TieredCheckOutcome[] | undefined => {
  const tierPolicy = input.policy.verificationTiers;
  if (!tierPolicy) {
    return undefined;
  }
  const outcomes: TieredCheckOutcome[] = [];
  if (input.facts.event === "pull_request") {
    const common = collectionProblems(
      input.facts.pullRequest.subject,
      input.facts.pullRequest.provenance,
      input.policy,
      "facts.pullRequest"
    );
    const result = evaluateTieredChecksValidated({
      checks: input.facts.pullRequest.tieredChecks ?? [],
      collectionReasons: common,
      lane: "pull_request",
      path: "facts.pullRequest.tieredChecks",
      policy: tierPolicy,
      subject: input.facts.pullRequest.subject,
      verificationProducer: input.policy.verification,
    });
    outcomes.push(...result.outcomes);
    for (const gate of VERIFICATION_GATES) {
      problems[gate].push(...result.blockingByGate[gate]);
    }
  } else {
    const candidateCommon = collectionProblems(
      input.facts.candidate.subject,
      input.facts.candidate.provenance,
      input.policy,
      "facts.candidate"
    );
    const candidateResult = evaluateTieredChecksValidated({
      checks: input.facts.candidate.tieredChecks ?? [],
      collectionReasons: candidateCommon,
      lane: "merge_group",
      path: "facts.candidate.tieredChecks",
      policy: tierPolicy,
      subject: input.facts.candidate.subject,
      verificationProducer: input.policy.verification,
    });
    outcomes.push(...candidateResult.outcomes);
    for (const gate of VERIFICATION_GATES) {
      problems[gate].push(...candidateResult.blockingByGate[gate]);
    }
    for (const [index, pr] of input.facts.admissions.entries()) {
      const admissionCommon = collectionProblems(
        pr.subject,
        pr.provenance,
        input.policy,
        `facts.admissions[${index}]`
      );
      const admissionResult = evaluateTieredChecksValidated({
        checks: pr.tieredChecks ?? [],
        collectionReasons: admissionCommon,
        lane: "pull_request",
        path: `facts.admissions[${index}].tieredChecks`,
        policy: tierPolicy,
        pullRequest: pr.subject.id,
        subject: pr.subject,
        verificationProducer: input.policy.verification,
      });
      outcomes.push(...admissionResult.outcomes);
      for (const gate of VERIFICATION_GATES) {
        problems.mergeability.push(...admissionResult.blockingByGate[gate]);
      }
    }
  }
  for (const gate of VERIFICATION_GATES) {
    if (
      problems[gate].length > 0 &&
      !problems.mergeability.some(
        (item) => item.code === "gate-blocked" && item.path === `gates.${gate}`
      )
    ) {
      problems.mergeability.push(
        reason("gate-blocked", `gates.${gate}`, `${gate} gate has not passed`)
      );
    }
  }
  return outcomes;
};

/** Pure facts/policy evaluation. Always validates the external shape before deciding. */
export const evaluateEvidence = (
  facts: unknown,
  policy: unknown
): EvaluationResult => {
  const validation = validateEvidenceInput(facts, policy);
  if (!validation.valid) {
    return { eligible: false, issues: validation.issues, status: "invalid" };
  }
  const { input } = validation;
  // Each version keeps its own agent-review rule; neither reads the other's records.
  if (isV2(input)) {
    const agentReview: AgentReviewOutcome[] = [];
    const problems = decide(input.facts, input.policy, (pr, path, blocked) => {
      const { outcome, reasons } = evaluateAgentReview(
        pr,
        input.policy.agentReview,
        path,
        blocked
      );
      agentReview.push(outcome);
      return reasons;
    });
    const tieredVerification = evaluatePolicyTiers(input, problems);
    return {
      agentReview,
      eligible: problems.mergeability.length === 0,
      gates: decisions(problems),
      input,
      modelAssessment: {
        assessment: input.facts.modelAssessment ?? null,
        authority: "advisory",
      },
      schemaVersion: 2,
      status: "evaluated",
      ...(tieredVerification === undefined ? {} : { tieredVerification }),
    };
  }
  const problems = decide(input.facts, input.policy, (pr, path) =>
    agentProblems(pr, input.policy, path)
  );
  return {
    eligible: problems.mergeability.length === 0,
    gates: decisions(problems),
    input,
    modelAssessment: {
      assessment: input.facts.modelAssessment ?? null,
      authority: "advisory",
    },
    schemaVersion: 1,
    status: "evaluated",
  };
};

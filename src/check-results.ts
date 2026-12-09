import { digest } from "./check-config.ts";
import { planDigest } from "./check-plan-profile.ts";
import type { PlannedCheck } from "./check-plan-types.ts";
import type {
  AggregateCheckResultsInput,
  CheckResultVerdict,
  VerifiedCheckResult,
} from "./check-result-types.ts";
import { verifyCheckResult } from "./verify-check-result.ts";

const blocked = (
  check: PlannedCheck,
  reason: string,
  attemptId: string | null = null,
  routeId: string | null = null
): VerifiedCheckResult => ({
  attemptId,
  checkId: check.id,
  evidenceIdentity: null,
  reasons: [reason],
  routeId,
  state: "blocked",
});

/**
 * Deterministic verification of trusted inputs. The caller authenticates policy,
 * current provider attempts and protected capture transport before this boundary.
 */
export const aggregateCheckResults = (
  input: AggregateCheckResultsInput
): CheckResultVerdict => {
  const { admission, attempts, observations } = input;
  const { plan } = admission;
  const { identity, ...body } = plan;
  const reasons: string[] = [];
  if (
    plan.schemaVersion !== 1 ||
    identity !== planDigest(body) ||
    plan.checks.length === 0 ||
    new Set(plan.checks.map((check) => check.id)).size !== plan.checks.length ||
    plan.checks.some(
      (check) =>
        check.commandDigest !== digest(JSON.stringify(check.command)) ||
        check.requirementsDigest !== planDigest(check.requirements)
    )
  ) {
    reasons.push("plan-invalid");
  }
  if (admission.status !== "ready") {
    reasons.push(`admission-${admission.status}`);
  }
  const current = attempts.filter((attempt) => attempt.state === "current");
  const reused = current.some((attempt, index) =>
    current.some(
      (other, position) =>
        position !== index &&
        (other.attemptId === attempt.attemptId ||
          other.provider?.jobId === attempt.provider?.jobId)
    )
  );
  if (reused) {
    reasons.push("attempt-identity-reused");
  }
  const checks = plan.checks.map((check): VerifiedCheckResult => {
    if (reasons.length > 0) {
      return blocked(check, reasons[0] ?? "plan-invalid");
    }
    const eligible = current.filter((attempt) => attempt.checkId === check.id);
    const [attempt] = eligible;
    if (attempt === undefined) {
      return blocked(check, "attempt-missing");
    }
    if (eligible.length !== 1) {
      return blocked(check, "attempt-duplicate");
    }
    const matching = observations.filter(
      (observation) =>
        observation.checkId === check.id &&
        observation.attemptId === attempt.attemptId
    );
    const [observation] = matching;
    if (observation === undefined) {
      return blocked(
        check,
        "result-missing",
        attempt.attemptId,
        attempt.routeId
      );
    }
    if (matching.length !== 1) {
      return blocked(
        check,
        "result-duplicate",
        attempt.attemptId,
        attempt.routeId
      );
    }
    return verifyCheckResult(plan, check, attempt, observation);
  });
  const excluded = observations
    .filter(
      (observation) =>
        !current.some(
          (attempt) =>
            attempt.checkId === observation.checkId &&
            attempt.attemptId === observation.attemptId
        )
    )
    .map((observation) => ({
      attemptId: observation.attemptId,
      checkId: observation.checkId,
      reason: attempts.some(
        (attempt) =>
          attempt.state === "superseded" &&
          attempt.checkId === observation.checkId &&
          attempt.attemptId === observation.attemptId
      )
        ? "attempt-superseded"
        : "attempt-not-admitted",
    }))
    .toSorted(
      (a, b) =>
        a.checkId.localeCompare(b.checkId) ||
        a.attemptId.localeCompare(b.attemptId)
    );
  let conclusion: CheckResultVerdict["conclusion"] = "success";
  if (checks.some((check) => check.state === "pending")) {
    conclusion = "pending";
  }
  if (
    reasons.length > 0 ||
    checks.some((check) =>
      ["failed", "canceled", "blocked"].includes(check.state)
    )
  ) {
    conclusion = "failure";
  }
  const verdict = {
    checks,
    conclusion,
    excluded,
    kind: "forge-check-verdict" as const,
    planIdentity: identity,
    reasons,
    schemaVersion: 1 as const,
  };
  return { ...verdict, identity: planDigest(verdict) };
};

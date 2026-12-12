import { digest } from "../src/check-config.ts";
import { planDigest } from "../src/check-plan-profile.ts";
import type { CheckPlanResult } from "../src/check-plan-types.ts";
import type {
  AggregateCheckResultsInput,
  CheckAttempt,
  CheckResultObservation,
} from "../src/check-result-types.ts";
import type { CheckReceipt, CheckSource } from "../src/check-types.ts";
import { parsedReceipt } from "./check-fixtures.ts";

export const uuid = (number: number) =>
  `00000000-0000-0000-0000-${String(number).padStart(12, "0")}`;
const hash = (number: number) => digest(String(number));
export const HEAD = "a".repeat(40);
export const BASE = "b".repeat(40);
export const RUNNER = "c".repeat(40);
export const REPOSITORY = "outfitter-dev/forge";
export const RECEIPT_START = "2026-12-09T16:00:01.000Z";
export const RECEIPT_FINISH = "2026-12-09T16:00:02.000Z";

export const checkResultsFixture = (): AggregateCheckResultsInput => {
  const requirements = {
    arch: "x64" as const,
    os: "linux" as const,
    toolchains: ["bun"],
  };
  const route = {
    id: "linux-hosted",
    isolationDigest: hash(4),
    provenanceDigest: hash(3),
    provenanceIdentity: "buildkite:outfitter/forge-shadow",
    toolchainPins: { bun: "1.4.4" },
    toolchainProfileDigest: planDigest({ bun: "1.4.4" }),
  };
  const checks = ["test", "typecheck"].map((id) => {
    const command = ["bun", "run", id];
    return {
      command,
      commandDigest: digest(JSON.stringify(command)),
      id,
      requirements,
      requirementsDigest: planDigest(requirements),
      routes: [route],
    };
  });
  const body = {
    base: BASE,
    checks,
    configDigest: hash(5),
    head: HEAD,
    kind: "pull-request" as const,
    policyDigest: hash(6),
    policyRevision: RUNNER,
    proposedConfigDigest: hash(5),
    repository: REPOSITORY,
    schemaVersion: 1 as const,
    trustedConfigDigest: hash(5),
  };
  const admission: CheckPlanResult = {
    changedChecks: [],
    plan: { ...body, identity: planDigest(body) },
    status: "ready",
    unavailableChecks: [],
  };
  const attempts: CheckAttempt[] = checks.map((check, index) => ({
    attemptId: uuid(index + 10),
    checkId: check.id,
    planIdentity: admission.plan.identity,
    provider: {
      buildId: uuid(3),
      buildSource: "api",
      jobId: uuid(index + 10),
      launcherDigest: hash(100),
      organizationId: uuid(1),
      pipelineId: uuid(2),
      queueId: uuid(4),
      stepKey: `shadow-${check.id}`,
    },
    routeId: route.id,
    runnerRevision: RUNNER,
    state: "current",
  }));
  const source: CheckSource = {
    base: BASE,
    coverage: "tracked-and-nonignored-untracked",
    dirty: false,
    head: HEAD,
    indexDigest: hash(8),
    mergeBase: BASE,
    tree: "d".repeat(40),
    untracked: 0,
    worktreeDigest: hash(7),
  };
  const observations: CheckResultObservation[] = attempts.map(
    (attempt, index) => {
      const check = checks[index];
      if (check === undefined) {
        throw new Error("Missing fixture check");
      }
      const receipt: CheckReceipt = {
        admission: "started",
        cancellation: null,
        cause: "unclassified",
        check: { commandDigest: check.commandDigest, id: check.id },
        completion: "observed",
        configAfter: body.configDigest,
        configBefore: body.configDigest,
        diagnostic: "command-passed",
        durationMs: 1000,
        evidence: "stable",
        exitCode: 0,
        finishedAt: RECEIPT_FINISH,
        kind: "forge-check",
        outcome: "passed",
        receiptId: uuid(index + 20),
        recording: { path: "/fixture/receipt.json", state: "persisted" },
        repository: REPOSITORY,
        route: {
          attemptId: attempt.attemptId,
          id: route.id,
          jobId: attempt.provider.jobId,
        },
        runtime: { arch: "x64", bun: "1.4.4", platform: "linux" },
        schemaVersion: 1,
        signal: null,
        sourceAfter: source,
        sourceBefore: source,
        startedAt: RECEIPT_START,
      };
      const receiptBytes = new TextEncoder().encode(JSON.stringify(receipt));
      return {
        attemptId: attempt.attemptId,
        capture: {
          attemptId: attempt.attemptId,
          checkId: check.id,
          execution: {
            finishedAt: "2026-12-09T16:00:03.000Z",
            id: attempt.attemptId,
            mode: "fresh",
            startedAt: "2026-12-09T16:00:00.000Z",
          },
          isolationDigest: route.isolationDigest,
          jobId: attempt.provider.jobId,
          kind: "forge-check-capture",
          native: { arch: "x64", os: "linux" },
          planIdentity: admission.plan.identity,
          provenanceDigest: route.provenanceDigest,
          provenanceIdentity: route.provenanceIdentity,
          receiptSha256: digest(receiptBytes),
          requirementsDigest: check.requirementsDigest,
          routeId: route.id,
          runnerExitCode: 0,
          runnerRevision: RUNNER,
          runtime: receipt.runtime,
          schemaVersion: 1,
          toolchainProfileDigest: route.toolchainProfileDigest,
        },
        checkId: check.id,
        job: {
          ...attempt.provider,
          commit: HEAD,
          exitStatus: 0,
          native: { arch: "x64", os: "linux" },
          producerIdentity: route.provenanceIdentity,
          repository: REPOSITORY,
          retried: false,
          retriedInJobId: null,
          softFailed: false,
          state: "passed",
          type: "script",
        },
        receiptBytes,
      };
    }
  );
  return { admission, attempts, observations };
};

export const changeReceipt = (
  observation: CheckResultObservation,
  change: (receipt: CheckReceipt) => void
): void => {
  if (!observation.receiptBytes || !observation.capture) {
    throw new Error("Missing fixture receipt");
  }
  const receipt = parsedReceipt(
    new TextDecoder().decode(observation.receiptBytes)
  );
  change(receipt);
  observation.receiptBytes = new TextEncoder().encode(JSON.stringify(receipt));
  observation.capture.receiptSha256 = digest(observation.receiptBytes);
};

import { isRecord } from "../github-response.ts";
import { isCommitSha } from "./check-run.ts";
import type { Decided } from "./gate-reading.ts";
import type { GateDeps } from "./gate.ts";
import { readCommitStatuses, readPullRequest } from "./github-app.ts";
import { judgeStatuses, parseStatuses } from "./status.ts";
import type { StatusPolicy } from "./status.ts";
import { verdictFor } from "./verdict.ts";

export const MAX_LANDING_CONFIRMATIONS = 3;

/** Only a completed successful check publication supplies historical evidence. */
export interface KnownCandidate {
  decision: Decided;
  passed?: Decided;
  confirmationAttempts?: number;
}

type CandidateIdentity = Pick<
  Decided,
  "candidatePullNumber" | "candidatePullHead"
>;

const matchingRepositoryPull = (
  pull: unknown,
  known: CandidateIdentity,
  repository: string
): pull is Record<string, unknown> =>
  isRecord(pull) &&
  pull.number === known.candidatePullNumber &&
  isRecord(pull.base) &&
  // An open stacked layer targets the branch below it until GitHub retargets
  // it (FOR-150). Merge evidence always requires main.
  (pull.base.ref === "main" ||
    (pull.merged === false && typeof pull.base.ref === "string")) &&
  isRecord(pull.base.repo) &&
  pull.base.repo.full_name === repository &&
  isRecord(pull.head) &&
  isCommitSha(pull.head.sha) &&
  isRecord(pull.head.repo) &&
  pull.head.repo.full_name === repository;

export const candidatePullMatches = (
  pull: unknown,
  known: CandidateIdentity,
  repository: string
): pull is Record<string, unknown> =>
  matchingRepositoryPull(pull, known, repository) &&
  isRecord(pull.head) &&
  pull.head.sha === known.candidatePullHead;

/** Reads scoped PR identity; callers separately enforce the original head for success. */
export const readCandidatePull = async (
  deps: Pick<GateDeps, "fetch" | "env">,
  token: string,
  identity: CandidateIdentity
): Promise<Record<string, unknown>> => {
  if (identity.candidatePullNumber === undefined) {
    throw new Error("Candidate PR number is missing");
  }
  const pull = await readPullRequest(
    deps.fetch,
    token,
    deps.env.FORGE_REPOSITORY,
    identity.candidatePullNumber
  );
  if (!matchingRepositoryPull(pull, identity, deps.env.FORGE_REPOSITORY)) {
    throw new Error("Candidate merge evidence has inconsistent PR identity");
  }
  return pull;
};

export const exactMergedPull = (
  pull: Record<string, unknown>,
  sha: string,
  now: number
): boolean => {
  const mergedAt =
    typeof pull.merged_at === "string"
      ? Date.parse(pull.merged_at)
      : Number.NaN;
  return (
    pull.merged === true &&
    pull.state === "closed" &&
    pull.merge_commit_sha === sha &&
    Number.isFinite(mergedAt) &&
    mergedAt <= now
  );
};

const passedBefore = (
  decision: Decided | undefined,
  mergedAt: number
): boolean =>
  decision?.verdict.conclusion === "success" &&
  decision.status.state === "success" &&
  Number.isFinite(Date.parse(decision.status.createdAt)) &&
  Date.parse(decision.status.createdAt) <= mergedAt;

const verifiedLanding = async (
  deps: Pick<GateDeps, "fetch" | "env" | "now">,
  token: string,
  sha: string,
  known: KnownCandidate,
  pull: Record<string, unknown>,
  current: Decided["status"] | undefined,
  policy: StatusPolicy
): Promise<boolean> => {
  const { decision } = known;
  if (decision.candidatePullHead === undefined) {
    return false;
  }
  const mergedAt =
    typeof pull.merged_at === "string"
      ? Date.parse(pull.merged_at)
      : Number.NaN;
  if (
    pull.merge_commit_sha !== sha ||
    !Number.isFinite(mergedAt) ||
    mergedAt > deps.now()
  ) {
    return false;
  }
  if (
    !passedBefore(known.passed, mergedAt) ||
    current?.state !== "success" ||
    !Number.isFinite(Date.parse(current.createdAt)) ||
    Date.parse(current.createdAt) > mergedAt
  ) {
    return false;
  }
  const read = await readCommitStatuses(
    deps.fetch,
    token,
    deps.env.FORGE_REPOSITORY,
    decision.candidatePullHead
  );
  const source = judgeStatuses(parseStatuses(read.items), policy);
  return (
    // An incomplete list cannot show that the newest source build passed.
    read.complete &&
    source.kind === "report" &&
    source.outcome === "passed" &&
    Date.parse(source.status.createdAt) <= mergedAt
  );
};

const obsoleteUnmergedHead = (
  pull: Record<string, unknown>,
  decision: Decided,
  repository: string
): boolean =>
  pull.merged === false &&
  (pull.state === "open" || pull.state === "closed") &&
  !candidatePullMatches(pull, decision, repository);

/** Queue absence is not merge evidence. Read the exact PR with the App token. */
export const reconcileCandidate = async (
  deps: Pick<GateDeps, "fetch" | "env" | "now">,
  token: string,
  sha: string,
  known: KnownCandidate,
  main: unknown,
  current: Decided["status"] | undefined,
  policy: StatusPolicy,
  observedPull?: Record<string, unknown>
): Promise<Decided> => {
  const { decision } = known;
  const retired = (failure: string | null): Decided => ({
    ...decision,
    candidateFailures: failure === null ? [] : [failure],
    candidateReconciliation: true,
    retiredCandidate: true,
    verdict: verdictFor(failure === null ? [] : ["candidate-invalid"]),
  });
  if (
    decision.candidatePullNumber === undefined ||
    decision.candidatePullHead === undefined
  ) {
    return retired("stored-identity");
  }
  const pull = observedPull ?? (await readCandidatePull(deps, token, decision));
  if (!matchingRepositoryPull(pull, decision, deps.env.FORGE_REPOSITORY)) {
    throw new Error("Candidate merge evidence has inconsistent PR identity");
  }
  if (obsoleteUnmergedHead(pull, decision, deps.env.FORGE_REPOSITORY)) {
    return retired("superseded-head");
  }
  if (
    !candidatePullMatches(pull, decision, deps.env.FORGE_REPOSITORY) ||
    (known.passed !== undefined &&
      !candidatePullMatches(pull, known.passed, deps.env.FORGE_REPOSITORY))
  ) {
    throw new Error(
      "Candidate merge evidence differs from its stored passing identity"
    );
  }
  if (pull.merged === true && pull.state === "closed") {
    return retired(
      (await verifiedLanding(deps, token, sha, known, pull, current, policy))
        ? null
        : "landing-evidence"
    );
  }
  if (pull.merged === false && pull.state === "open") {
    if (main === decision.candidateBase) {
      return retired("removed-unmerged");
    }
    if (
      main === sha &&
      (known.confirmationAttempts ?? 0) < MAX_LANDING_CONFIRMATIONS
    ) {
      return {
        ...decision,
        candidateReconciliation: true,
        verdict: verdictFor(["candidate-refresh-pending"]),
      };
    }
    return retired("landing-unconfirmed");
  }
  if (pull.merged === false && pull.state === "closed") {
    return retired("closed-unmerged");
  }
  throw new Error("Candidate merge evidence is incomplete");
};

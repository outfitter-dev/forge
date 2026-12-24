import { isRecord } from "../github-response.ts";
import {
  candidatePullMatches,
  exactMergedPull,
  readCandidatePull,
  reconcileCandidate,
} from "./candidate-landing.ts";
import type { KnownCandidate } from "./candidate-landing.ts";
import type { GateDeps } from "./gate.ts";
import {
  GitHubAppError,
  PULL_REQUEST_REVIEW_STATE_CHANGED_STEP,
  readCommitPullRequests,
  readCommitStatuses,
  readMergeQueue,
  readPullRequestReviewState,
} from "./github-app.ts";
import type { MergeQueueRead } from "./github-app.ts";
import { inspectMergeQueue } from "./merge-candidate.ts";
import type { MergeCandidate } from "./merge-candidate.ts";
import {
  judgeStatuses,
  latestTrustedStatus,
  parseStatuses,
  unreadableStatus,
} from "./status.ts";
import type { CommitStatus, StatusOutcome, StatusPolicy } from "./status.ts";
import { decide, headPullRequests, verdictFor } from "./verdict.ts";
import type { Blocker, Verdict } from "./verdict.ts";

export interface Decided {
  status: CommitStatus;
  verdict: Verdict;
  candidate?: boolean;
  candidateFailures?: readonly string[];
  candidatePullHead?: string;
  candidatePullNumber?: number;
  candidateBase?: string | null;
  retiredCandidate?: boolean;
  candidateReconciliation?: boolean;
}
export type Reading = Decided | { reason: string };

const readCandidate = async (
  deps: Pick<GateDeps, "fetch" | "env">,
  token: string,
  candidate: MergeCandidate,
  status: CommitStatus,
  outcome: StatusOutcome,
  policy: StatusPolicy
): Promise<Decided> => {
  const verdict = decide(outcome, [candidate.pull], deps.env.FORGE_HOLD_LABEL);
  const source = await readCommitStatuses(
    deps.fetch,
    token,
    deps.env.FORGE_REPOSITORY,
    candidate.pullSha
  );
  const prStatus = judgeStatuses(parseStatuses(source.items), policy);
  const blockers = [...verdict.blockers];
  if (candidate.failedChecks.length > 0) {
    blockers.push("candidate-invalid");
  } else if (candidate.behind) {
    blockers.push("candidate-queued");
  }
  if (candidate.unresolved) {
    blockers.push("review-unresolved");
  }
  if (!source.complete) {
    // An incomplete list cannot show that the newest build passed.
    blockers.push("pr-checks-unavailable");
  } else if (
    prStatus.kind === "ignore" &&
    prStatus.reason === "status-pending"
  ) {
    blockers.push("pr-checks-pending");
  } else if (prStatus.kind !== "report" || prStatus.outcome !== "passed") {
    blockers.push("pr-checks-unavailable");
  }
  return {
    candidate: true,
    candidateBase: candidate.baseSha,
    candidateFailures: candidate.failedChecks,
    candidatePullHead: candidate.pullSha,
    candidatePullNumber: candidate.pull.number,
    status,
    verdict: verdictFor(blockers),
  };
};

/**
 * The queue read lists the first 100 review threads of each entry. Where a
 * pull request has more, its threads are read to the end as the ordinary
 * gate reads them, bound to the head the entry was built from. When that
 * read fails or cannot finish, the entry stays failed on `threads`.
 */
const withAllThreads = async (
  deps: Pick<GateDeps, "fetch" | "env">,
  token: string,
  candidate: MergeCandidate
): Promise<MergeCandidate> => {
  if (candidate.moreThreads !== true) {
    return candidate;
  }
  try {
    const review = await readPullRequestReviewState(
      deps.fetch,
      token,
      deps.env.FORGE_REPOSITORY,
      candidate.pull.number,
      candidate.pullSha
    );
    const { moreThreads: _read, ...complete } = candidate;
    return {
      ...complete,
      failedChecks: candidate.failedChecks.filter((name) => name !== "threads"),
      unresolved: review.unresolved,
    };
  } catch {
    return candidate;
  }
};

const readGateQueue = async (
  deps: Pick<GateDeps, "fetch" | "env" | "invalidateCandidates">,
  token: string
): Promise<MergeQueueRead & ReturnType<typeof inspectMergeQueue>> => {
  try {
    const snapshot = await readMergeQueue(
      deps.fetch,
      token,
      deps.env.FORGE_REPOSITORY
    );
    const listed = inspectMergeQueue(
      snapshot.repository,
      deps.env.FORGE_REPOSITORY,
      snapshot.policy
    );
    const observed = {
      ...listed,
      candidates: await Promise.all(
        listed.candidates.map((candidate) =>
          withAllThreads(deps, token, candidate)
        )
      ),
    };
    if (snapshot.policy.kind === "disabled" || !snapshot.policy.singleton) {
      await deps.invalidateCandidates?.();
    } else if (
      snapshot.waitingEntries > 0 ||
      observed.candidates.some((candidate) => candidate.failedChecks.length > 0)
    ) {
      // A waiting entrant cannot prove that an older stored candidate is gone,
      // and a failing entry says nothing good about the others. Revoke every
      // stored pass except the built entries this same read qualified: a lower
      // stack layer does not depend on the layers above it (FOR-150).
      await deps.invalidateCandidates?.(
        new Set(
          observed.candidates
            .filter((candidate) => candidate.failedChecks.length === 0)
            .map((candidate) => candidate.sha)
        )
      );
    }
    return { ...snapshot, ...observed };
  } catch (error) {
    await deps.invalidateCandidates?.();
    throw error;
  }
};

const readListedCandidate = async (
  deps: Pick<GateDeps, "fetch" | "env" | "now">,
  token: string,
  candidate: MergeCandidate,
  status: CommitStatus,
  outcome: StatusOutcome,
  policy: StatusPolicy,
  known: KnownCandidate | undefined
): Promise<Reading> => {
  const { sha } = candidate;
  const identity = {
    candidatePullHead: candidate.pullSha,
    candidatePullNumber: candidate.pull.number,
  };
  if (
    known !== undefined &&
    (identity.candidatePullHead !== known.decision.candidatePullHead ||
      identity.candidatePullNumber !== known.decision.candidatePullNumber)
  ) {
    throw new Error(
      "The live candidate identity differs from its stored identity"
    );
  }
  const pull = await readCandidatePull(deps, token, identity);
  if (!candidatePullMatches(pull, identity, deps.env.FORGE_REPOSITORY)) {
    throw new Error(
      "Listed candidate PR head differs from its generated binding"
    );
  }
  if (known === undefined && exactMergedPull(pull, sha, deps.now())) {
    return { reason: "candidate-already-landed" };
  }
  if (
    known !== undefined &&
    (pull.merged === true || candidate.baseSha === sha)
  ) {
    const main = candidate.baseSha;
    return await reconcileCandidate(
      deps,
      token,
      sha,
      known,
      main,
      status,
      policy,
      pull
    );
  }
  if (pull.merged !== false || pull.state !== "open") {
    return {
      candidate: true,
      ...identity,
      candidateBase: candidate.baseSha,
      candidateFailures: ["pull-not-open"],
      retiredCandidate: true,
      status,
      verdict: verdictFor(["candidate-invalid"]),
    };
  }
  // The queue and the exact PR read must both name main before the front
  // entry can pass; while a stack retarget is in flight they can disagree.
  const retargeting = !(isRecord(pull.base) && pull.base.ref === "main");
  return await readCandidate(
    deps,
    token,
    retargeting ? { ...candidate, behind: true } : candidate,
    status,
    outcome,
    policy
  );
};

const readOrdinaryHeads = async (
  deps: Pick<GateDeps, "fetch" | "env" | "log">,
  token: string,
  sha: string,
  status: CommitStatus,
  outcome: StatusOutcome,
  heads: ReturnType<typeof headPullRequests>
): Promise<Decided> => {
  const baseVerdict = decide(outcome, heads, deps.env.FORGE_HOLD_LABEL);
  const results = await Promise.allSettled(
    heads.map((head) =>
      readPullRequestReviewState(
        deps.fetch,
        token,
        deps.env.FORGE_REPOSITORY,
        head.number,
        sha
      )
    )
  );
  if (
    results.some(
      (entry) => entry.status === "fulfilled" && entry.value.unresolved
    )
  ) {
    return {
      status,
      verdict: verdictFor([...baseVerdict.blockers, "review-unresolved"]),
    };
  }
  const rejected = results.find((entry) => entry.status === "rejected");
  if (rejected !== undefined) {
    if (
      rejected.reason instanceof GitHubAppError &&
      rejected.reason.step === PULL_REQUEST_REVIEW_STATE_CHANGED_STEP
    ) {
      throw rejected.reason;
    }
    deps.log({
      error:
        rejected.reason instanceof Error
          ? rejected.reason.message
          : String(rejected.reason),
      event: "gate.review-unavailable",
      repository: deps.env.FORGE_REPOSITORY,
      sha,
    });
    if (baseVerdict.conclusion !== "success") {
      return { status, verdict: baseVerdict };
    }
    return { status, verdict: verdictFor(["review-unavailable"]) };
  }
  return { status, verdict: baseVerdict };
};

/** What the list reads behind a decision could not read to the end. */
interface Gaps {
  pulls: boolean;
  statuses: boolean;
}

/**
 * Every decision leaves through here. A decision that rests on a list read
 * that did not reach its end carries a blocker for it, so it cannot pass.
 */
const withGaps = (decided: Decided, gaps: Gaps): Decided => {
  const missing: Blocker[] = [];
  if (gaps.statuses) {
    missing.push("status-unreadable");
  }
  if (gaps.pulls) {
    missing.push("pulls-unreadable");
  }
  return missing.length === 0
    ? decided
    : {
        ...decided,
        verdict: verdictFor([...decided.verdict.blockers, ...missing]),
      };
};

/**
 * Judges the trusted status in the statuses that were read. With an
 * incomplete list and no trusted status, a placeholder lets the commit be
 * classified; it says nothing about the build, so no build blocker is
 * invented, and `withGaps` adds the blocker that names the real reason.
 */
const judgeCommitStatus = (
  statuses: unknown[],
  policy: StatusPolicy,
  gaps: Gaps
): {
  found: CommitStatus | undefined;
  outcome: StatusOutcome;
  status: CommitStatus | undefined;
} => {
  const parsed = parseStatuses(statuses);
  const judgment = judgeStatuses(parsed, policy);
  const found = latestTrustedStatus(parsed, policy);
  if (found === undefined && gaps.statuses) {
    return { found, outcome: "passed", status: unreadableStatus(policy) };
  }
  return {
    found,
    outcome: judgment.kind === "report" ? judgment.outcome : "pending",
    status: found,
  };
};

const classifyCommit = async (
  deps: Pick<
    GateDeps,
    "fetch" | "env" | "log" | "now" | "knownCandidate" | "invalidateCandidates"
  >,
  token: string,
  sha: string,
  policy: StatusPolicy,
  lists: { pulls: unknown[]; statuses: unknown[] },
  gaps: Gaps
): Promise<Reading> => {
  const { env } = deps;
  const { found, outcome, status } = judgeCommitStatus(
    lists.statuses,
    policy,
    gaps
  );
  const heads = headPullRequests(lists.pulls, env.FORGE_REPOSITORY, sha);
  const known = deps.knownCandidate?.(sha);
  let snapshot: MergeQueueRead & ReturnType<typeof inspectMergeQueue>;
  try {
    snapshot = await readGateQueue(deps, token);
  } catch (error) {
    // A readable negative source status can revoke an old PR pass while
    // queue classification is unavailable. An unknown SHA cannot turn green.
    const adverse = decide(outcome, heads, env.FORGE_HOLD_LABEL);
    if (
      status !== undefined &&
      heads.length > 0 &&
      known === undefined &&
      (gaps.statuses || gaps.pulls || adverse.conclusion !== "success")
    ) {
      return { status, verdict: adverse };
    }
    throw error;
  }
  const candidate = snapshot.candidates.find((entry) => entry.sha === sha);
  if (candidate !== undefined || known !== undefined) {
    deps.log({
      event: "gate.candidate-read",
      failedChecks: candidate?.failedChecks ?? null,
      main: snapshot.main,
      members: snapshot.members,
      policy: snapshot.policy,
      repository: env.FORGE_REPOSITORY,
      sha,
    });
  }
  if (candidate === undefined && known !== undefined) {
    if (snapshot.waitingEntries > 0) {
      throw new Error(
        "A waiting queue entry cannot prove candidate retirement"
      );
    }
    return await reconcileCandidate(
      deps,
      token,
      sha,
      known,
      snapshot.main,
      gaps.statuses ? undefined : found,
      policy
    );
  }
  if (status === undefined) {
    return { reason: "no-trusted-status" };
  }
  if (candidate !== undefined) {
    return await readListedCandidate(
      deps,
      token,
      candidate,
      status,
      outcome,
      policy,
      known
    );
  }
  if (heads.length === 0) {
    return { reason: "not-an-open-pull-request-head" };
  }
  return await readOrdinaryHeads(deps, token, sha, status, outcome, heads);
};

/** Classifies candidate SHAs before considering commit-associated PR heads. */
export const readGateCommit = async (
  deps: Pick<
    GateDeps,
    "fetch" | "env" | "log" | "now" | "knownCandidate" | "invalidateCandidates"
  >,
  token: string,
  sha: string,
  policy: StatusPolicy
): Promise<Reading> => {
  const { env } = deps;
  const [statuses, pulls] = await Promise.all([
    readCommitStatuses(deps.fetch, token, env.FORGE_REPOSITORY, sha),
    readCommitPullRequests(deps.fetch, token, env.FORGE_REPOSITORY, sha),
  ]);
  const gaps = { pulls: !pulls.complete, statuses: !statuses.complete };
  const reading = await classifyCommit(
    deps,
    token,
    sha,
    policy,
    { pulls: pulls.items, statuses: statuses.items },
    gaps
  );
  if ("verdict" in reading) {
    return withGaps(reading, gaps);
  }
  if (gaps.pulls && reading.reason === "not-an-open-pull-request-head") {
    // The part that was read names no open head; the rest might.
    throw new Error("The commit's pull requests could not be read completely");
  }
  return reading;
};

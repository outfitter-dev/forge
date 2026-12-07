import type { GateDeps } from "./gate.ts";
import {
  readCommitPullRequests,
  readCommitStatuses,
  readMergeQueue,
} from "./github-app.ts";
import { mergeCandidates } from "./merge-candidate.ts";
import { judgeStatuses, latestTrustedStatus, parseStatuses } from "./status.ts";
import type { CommitStatus, StatusPolicy } from "./status.ts";
import { decide, headPullRequests } from "./verdict.ts";
import type { Verdict } from "./verdict.ts";

export interface Decided {
  status: CommitStatus;
  verdict: Verdict;
  candidate?: boolean;
  candidatePullHead?: string;
}
export type Reading = Decided | { reason: string };

/** Re-reads the subject and its trusted checks for one proposed gate decision. */
export const readGateCommit = async (
  deps: Pick<GateDeps, "fetch" | "env">,
  token: string,
  sha: string,
  policy: StatusPolicy
): Promise<Reading> => {
  const { env } = deps;
  const [statuses, pulls] = await Promise.all([
    readCommitStatuses(deps.fetch, token, env.FORGE_REPOSITORY, sha),
    readCommitPullRequests(deps.fetch, token, env.FORGE_REPOSITORY, sha),
  ]);
  const heads = headPullRequests(pulls, env.FORGE_REPOSITORY, sha);
  const candidate =
    heads.length === 0
      ? mergeCandidates(
          await readMergeQueue(deps.fetch, token, env.FORGE_REPOSITORY),
          env.FORGE_REPOSITORY
        ).find((entry) => entry.sha === sha)
      : undefined;
  if (heads.length === 0 && candidate === undefined) {
    return { reason: "not-an-open-pull-request-head" };
  }
  const parsed = parseStatuses(statuses);
  const judgment = judgeStatuses(parsed, policy);
  const status = latestTrustedStatus(parsed, policy);
  if (status === undefined) {
    return { reason: "no-trusted-status" };
  }
  if (judgment.kind === "ignore" && judgment.reason !== "status-pending") {
    return { reason: judgment.reason };
  }
  const verdict = decide(
    judgment.kind === "report" ? judgment.outcome : "pending",
    candidate === undefined ? heads : [candidate.pull],
    env.FORGE_HOLD_LABEL
  );
  if (candidate !== undefined) {
    const prStatus = judgeStatuses(
      parseStatuses(
        await readCommitStatuses(
          deps.fetch,
          token,
          env.FORGE_REPOSITORY,
          candidate.pullSha
        )
      ),
      policy
    );
    const blockers = [...verdict.blockers];
    if (candidate.invalid) {
      blockers.push("candidate-invalid");
    }
    if (candidate.unresolved) {
      blockers.push("review-unresolved");
    }
    if (prStatus.kind !== "report" || prStatus.outcome !== "passed") {
      blockers.push("pr-checks-unavailable");
    }
    return {
      candidate: true,
      candidatePullHead: candidate.pullSha,
      status,
      verdict: {
        blockers,
        conclusion: blockers.length === 0 ? "success" : "failure",
      },
    };
  }
  return {
    status,
    verdict,
  };
};

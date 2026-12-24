import { UNREADABLE_STATE } from "./status.ts";
import type { CommitStatus } from "./status.ts";
import type { Blocker, Verdict } from "./verdict.ts";

export const CHECK_NAME = "Forge gate";
export const REEVALUATE = "reevaluate";

const BLOCKERS: Record<Blocker, string> = {
  "candidate-invalid": "the live merge candidate could not be qualified",
  "candidate-queued": "the merge candidate is queued behind the layer below it",
  "candidate-refresh-pending": "the merge candidate awaits a fresh evaluation",
  "checks-errored": "the checks errored or were canceled",
  "checks-failed": "the checks failed",
  "checks-pending": "the checks are still running",
  draft: "the pull request is a draft",
  held: "the pull request is on hold",
  "pr-checks-pending": "the pull request's checks are still running",
  "pr-checks-unavailable": "the pull request's current checks have not passed",
  "pulls-unreadable": "the commit's pull requests could not be read completely",
  "review-unavailable": "the pull request's review state could not be read",
  "review-unresolved": "the pull request has unresolved review findings",
  "status-unreadable": "the commit's statuses could not be read completely",
};

const title = (verdict: Verdict): string =>
  verdict.conclusion === "success"
    ? "Passed: the checks passed"
    : `${verdict.conclusion === "pending" ? "Waiting" : "Blocked"}: ${verdict.blockers.map((blocker) => BLOCKERS[blocker]).join(", ")}`;

const SHA = /^[0-9a-f]{40}$/u;

/** The external ID ties a check run back to the commit it reports. */
export const externalId = (sha: string): string => `status:${sha}`;

export const parseExternalId = (value: unknown): string | null => {
  if (typeof value !== "string" || !value.startsWith("status:")) {
    return null;
  }
  const sha = value.slice("status:".length);
  return SHA.test(sha) ? sha : null;
};

export const isCommitSha = (value: unknown): value is string =>
  typeof value === "string" && SHA.test(value);

/** Milliseconds from Buildkite posting the status to now, or null. */
export const statusLatency = (
  status: CommitStatus,
  now: number
): number | null => {
  const posted = Date.parse(status.createdAt);
  return Number.isNaN(posted) ? null : Math.max(0, now - posted);
};

/**
 * Renders the Forge gate check run. Its conclusion is the gate's verdict:
 * `success` only when nothing blocks the pull request.
 */
export const renderCheckRun = (options: {
  candidateFailures?: readonly string[] | undefined;
  context: string;
  holdLabel: string;
  now: number;
  sha: string;
  status: CommitStatus;
  verdict: Verdict;
}): Record<string, unknown> => {
  const { context, holdLabel, now, sha, status, verdict } = options;
  const ms = statusLatency(status, now);
  const failures = options.candidateFailures ?? [];
  const build =
    status.targetUrl === null
      ? "Buildkite"
      : `[Buildkite](${status.targetUrl})`;
  const lines = [
    status.state === UNREADABLE_STATE
      ? `No \`${context}\` status from the Buildkite bot was among the statuses read on \`${sha}\`.`
      : `${build} reported \`${status.state}\` for \`${context}\` on \`${sha}\`${status.description === null ? "." : `: ${status.description}.`}`,
    verdict.blockers.includes("candidate-invalid") && failures.length > 0
      ? `Failed candidate checks: ${failures.join(", ")}.`
      : null,
    verdict.blockers.includes("draft")
      ? "The pull request is a draft. Mark it ready for review to pass."
      : null,
    verdict.blockers.includes("held")
      ? `The \`${holdLabel}\` label holds the pull request. Remove it to pass.`
      : null,
    verdict.blockers.includes("review-unavailable")
      ? "Review state could not be read from GitHub. The gate stays pending until a fresh read succeeds."
      : null,
    verdict.blockers.includes("review-unresolved")
      ? "Resolve every review thread and address requested changes to pass."
      : null,
    verdict.blockers.includes("status-unreadable")
      ? "The commit's list of statuses is longer than the gate reads, or could not be followed to its end, so the newest Buildkite status is not established. The gate cannot pass this commit; push a new commit for a fresh decision."
      : null,
    verdict.blockers.includes("pulls-unreadable")
      ? "The list of pull requests on this commit could not be read to its end, so the gate cannot establish that none of them blocks it."
      : null,
    ms === null
      ? null
      : `Decided ${(ms / 1000).toFixed(1)}s after Buildkite posted its status.`,
    "",
    `Only the \`${context}\` status posted by \`${status.creatorLogin ?? "the Buildkite bot"}\` counts.`,
  ].filter((line): line is string => line !== null);
  return {
    actions: [
      {
        description: "Read the commit's statuses again",
        identifier: REEVALUATE,
        label: "Re-evaluate",
      },
    ],
    ...(verdict.conclusion === "pending"
      ? {}
      : {
          completed_at: new Date(now).toISOString(),
          conclusion: verdict.conclusion,
        }),
    ...(status.targetUrl === null ? {} : { details_url: status.targetUrl }),
    external_id: externalId(sha),
    head_sha: sha,
    name: CHECK_NAME,
    output: { summary: lines.join("\n"), title: title(verdict) },
    status: verdict.conclusion === "pending" ? "in_progress" : "completed",
  };
};

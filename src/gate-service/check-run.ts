import type { StatusOutcome, CommitStatus } from "./status.ts";

export const CHECK_NAME = "Forge gate";
export const REEVALUATE = "reevaluate";

const TITLES: Record<StatusOutcome, string> = {
  errored: "Report only: the checks errored or were canceled",
  failed: "Report only: the checks failed",
  passed: "Report only: the checks passed",
};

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
 * Renders the report-only check run. The conclusion is always `neutral`
 * until the gate becomes required; the title carries the result.
 */
export const renderCheckRun = (options: {
  context: string;
  now: number;
  outcome: StatusOutcome;
  sha: string;
  status: CommitStatus;
}): Record<string, unknown> => {
  const { context, now, outcome, sha, status } = options;
  const ms = statusLatency(status, now);
  const build =
    status.targetUrl === null
      ? "Buildkite"
      : `[Buildkite](${status.targetUrl})`;
  const lines = [
    `${build} reported \`${status.state}\` for \`${context}\` on \`${sha}\`${status.description === null ? "." : `: ${status.description}.`}`,
    ms === null
      ? null
      : `Reported ${(ms / 1000).toFixed(1)}s after Buildkite posted its status.`,
    "",
    `This check is report-only. It counts only the \`${context}\` status posted by \`${status.creatorLogin ?? "the Buildkite bot"}\`, and does not block merging yet.`,
  ].filter((line): line is string => line !== null);
  return {
    actions: [
      {
        description: "Read the commit's statuses again",
        identifier: REEVALUATE,
        label: "Re-evaluate",
      },
    ],
    completed_at: new Date(now).toISOString(),
    conclusion: "neutral",
    ...(status.targetUrl === null ? {} : { details_url: status.targetUrl }),
    external_id: externalId(sha),
    head_sha: sha,
    name: CHECK_NAME,
    output: { summary: lines.join("\n"), title: TITLES[outcome] },
    status: "completed",
  };
};

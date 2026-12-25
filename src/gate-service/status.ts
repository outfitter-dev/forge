import { isRecord } from "../github-response.ts";

/** The one status context and author whose result Forge reports. */
export interface StatusPolicy {
  /** Context Buildkite posts for the pipeline, such as `buildkite/forge-check`. */
  context: string;
  /** GitHub user ID of the Buildkite App's bot account (`buildkite[bot]`). */
  creatorId: number;
}

export interface CommitStatus {
  context: string;
  createdAt: string;
  creatorId: number | null;
  creatorLogin: string | null;
  description: string | null;
  state: string;
  targetUrl: string | null;
}

export type StatusOutcome = "passed" | "failed" | "errored" | "pending";

export type StatusJudgment =
  | { kind: "ignore"; reason: "no-trusted-status" | "status-pending" }
  | { kind: "report"; outcome: StatusOutcome; status: CommitStatus };

const text = (value: unknown): string | null =>
  typeof value === "string" ? value : null;

const parseStatus = (value: unknown): CommitStatus | null => {
  if (
    !isRecord(value) ||
    typeof value.context !== "string" ||
    typeof value.state !== "string" ||
    typeof value.created_at !== "string"
  ) {
    return null;
  }
  const creator = isRecord(value.creator) ? value.creator : null;
  return {
    context: value.context,
    createdAt: value.created_at,
    creatorId: typeof creator?.id === "number" ? creator.id : null,
    creatorLogin: text(creator?.login),
    description: text(value.description),
    state: value.state,
    targetUrl: text(value.target_url),
  };
};

/**
 * Whether a commit-status list entry has the fields the gate reads: its
 * context and state, a time that orders it, and an author with an id.
 * GitHub sends no author for a deleted account; such a status is readable
 * and never trusted.
 */
export const readableStatus = (value: unknown): boolean => {
  const status = parseStatus(value);
  if (status === null || Number.isNaN(Date.parse(status.createdAt))) {
    return false;
  }
  const creator = isRecord(value) ? value.creator : undefined;
  return (
    creator === null ||
    creator === undefined ||
    (isRecord(creator) && typeof creator.id === "number")
  );
};

/**
 * Parses GitHub's list of statuses for a commit. Malformed entries drop out;
 * the list read reports a list that holds one as incomplete.
 */
export const parseStatuses = (value: unknown): CommitStatus[] =>
  Array.isArray(value)
    ? value
        .map(parseStatus)
        .filter((status): status is CommitStatus => status !== null)
    : [];

const OUTCOMES: Record<string, StatusOutcome> = {
  error: "errored",
  failure: "failed",
  success: "passed",
};

/**
 * Picks the newest status in the gate context posted by the Buildkite bot.
 * Statuses from any other author, including ones that reuse the context,
 * are ignored. The newest trusted status wins, so a rebuild's result
 * replaces the build before it.
 */
export const latestTrustedStatus = (
  statuses: readonly CommitStatus[],
  policy: StatusPolicy
): CommitStatus | undefined => {
  const trusted = statuses
    .filter(
      (status) =>
        status.context === policy.context &&
        status.creatorId === policy.creatorId
    )
    .toSorted((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  const [newest] = trusted;
  return newest;
};

export const judgeStatuses = (
  statuses: readonly CommitStatus[],
  policy: StatusPolicy
): StatusJudgment => {
  const newest = latestTrustedStatus(statuses, policy);
  if (newest === undefined) {
    return { kind: "ignore", reason: "no-trusted-status" };
  }
  const outcome = OUTCOMES[newest.state];
  if (outcome === undefined) {
    return { kind: "ignore", reason: "status-pending" };
  }
  return { kind: "report", outcome, status: newest };
};

/** The state of the placeholder used when no trusted status could be established. */
export const UNREADABLE_STATE = "unreadable";

/**
 * Stands in for Buildkite's status on a commit whose status list was read
 * incompletely and showed no trusted status. It never judges as passed.
 */
export const unreadableStatus = (policy: StatusPolicy): CommitStatus => ({
  context: policy.context,
  createdAt: "",
  creatorId: null,
  creatorLogin: null,
  description: null,
  state: UNREADABLE_STATE,
  targetUrl: null,
});

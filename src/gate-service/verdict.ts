import { isRecord } from "../github-response.ts";
import type { StatusOutcome } from "./status.ts";

/** The open pull request whose head the gate is judging. */
export interface GatePullRequest {
  draft: boolean;
  labels: readonly string[];
  number: number;
}

/** Why the gate refuses a pull request. Order is the order shown. */
export type Blocker = "checks-failed" | "checks-errored" | "draft" | "held";

export interface Verdict {
  blockers: readonly Blocker[];
  conclusion: "failure" | "success";
}

/**
 * Picks the open pull request from `repository` whose head is `sha`.
 * Fork pull requests, closed ones and older commits do not count.
 */
export const pullRequestForHead = (
  pulls: unknown,
  repository: string,
  sha: string
): GatePullRequest | null => {
  if (!Array.isArray(pulls)) {
    return null;
  }
  for (const pull of pulls) {
    if (
      isRecord(pull) &&
      pull.state === "open" &&
      typeof pull.number === "number" &&
      isRecord(pull.head) &&
      pull.head.sha === sha &&
      isRecord(pull.head.repo) &&
      pull.head.repo.full_name === repository
    ) {
      const labels = Array.isArray(pull.labels)
        ? pull.labels
            .map((label) => (isRecord(label) ? label.name : null))
            .filter((name): name is string => typeof name === "string")
        : [];
      return { draft: pull.draft === true, labels, number: pull.number };
    }
  }
  return null;
};

/**
 * The gate passes only when Buildkite's check passed, the pull request is
 * ready for review and nobody has put it on hold. Anything else fails.
 */
export const decide = (
  outcome: StatusOutcome,
  pull: GatePullRequest,
  holdLabel: string
): Verdict => {
  const blockers: Blocker[] = [];
  if (outcome === "failed") {
    blockers.push("checks-failed");
  }
  if (outcome === "errored") {
    blockers.push("checks-errored");
  }
  if (pull.draft) {
    blockers.push("draft");
  }
  if (pull.labels.includes(holdLabel)) {
    blockers.push("held");
  }
  return {
    blockers,
    conclusion: blockers.length === 0 ? "success" : "failure",
  };
};

import { isRecord } from "../github-response.ts";
import type { StatusOutcome } from "./status.ts";

/** The open pull request whose head the gate is judging. */
export interface GatePullRequest {
  draft: boolean;
  labels: readonly string[];
  number: number;
}

/** Why the gate refuses a pull request. Order is the order shown. */
export type Blocker =
  | "checks-failed"
  | "checks-errored"
  | "checks-pending"
  | "draft"
  | "held"
  | "candidate-invalid"
  | "candidate-refresh-pending"
  | "candidate-queued"
  | "pr-checks-unavailable"
  | "pr-checks-pending"
  | "review-unavailable"
  | "review-unresolved"
  | "status-unreadable"
  | "pulls-unreadable";

export interface Verdict {
  blockers: readonly Blocker[];
  conclusion: "failure" | "pending" | "success";
}

/** Pending evidence blocks landing while leaving the native queue waiting. */
export const verdictFor = (blockers: readonly Blocker[]): Verdict => {
  if (blockers.length === 0) {
    return { blockers, conclusion: "success" };
  }
  const waiting = blockers.every(
    (blocker) =>
      blocker === "checks-pending" ||
      blocker === "pr-checks-pending" ||
      blocker === "candidate-refresh-pending" ||
      blocker === "candidate-queued" ||
      blocker === "review-unavailable"
  );
  return { blockers, conclusion: waiting ? "pending" : "failure" };
};

/**
 * Lists every open pull request from `repository` whose head is `sha`.
 * Fork pull requests, closed ones and older commits do not count. A check
 * run belongs to the commit, so all of them share one verdict.
 */
export const headPullRequests = (
  pulls: unknown,
  repository: string,
  sha: string
): GatePullRequest[] => {
  if (!Array.isArray(pulls)) {
    return [];
  }
  const heads: GatePullRequest[] = [];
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
      heads.push({ draft: pull.draft === true, labels, number: pull.number });
    }
  }
  return heads;
};

/** Lower-cases ASCII `A` to `Z` only, as GitHub compares label names. */
const asciiLower = (value: string): string =>
  value.replaceAll(/[A-Z]/gu, (letter) => letter.toLowerCase());

/** A label holds when it equals the hold label, ignoring ASCII case. */
export const isHeld = (pull: GatePullRequest, holdLabel: string): boolean =>
  pull.labels.some((label) => asciiLower(label) === asciiLower(holdLabel));

/**
 * The gate passes only when Buildkite's check passed and every pull request
 * on the commit is ready for review and not on hold. Anything else fails,
 * so pull requests that share a commit can only make the verdict stricter.
 */
export const decide = (
  outcome: StatusOutcome,
  pulls: readonly GatePullRequest[],
  holdLabel: string
): Verdict => {
  const blockers: Blocker[] = [];
  if (outcome === "pending") {
    blockers.push("checks-pending");
  }
  if (outcome === "failed") {
    blockers.push("checks-failed");
  }
  if (outcome === "errored") {
    blockers.push("checks-errored");
  }
  if (pulls.some((pull) => pull.draft)) {
    blockers.push("draft");
  }
  if (pulls.some((pull) => isHeld(pull, holdLabel))) {
    blockers.push("held");
  }
  return verdictFor(blockers);
};

export const sameVerdict = (a: Verdict, b: Verdict): boolean =>
  a.conclusion === b.conclusion &&
  a.blockers.join(",") === b.blockers.join(",");

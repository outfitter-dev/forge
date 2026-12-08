import { isRecord } from "../github-response.ts";
import { isCommitSha } from "./check-run.ts";
import type { MainQueuePolicy } from "./queue-rules.ts";
import type { GatePullRequest } from "./verdict.ts";

export interface MergeCandidate {
  sha: string;
  pullSha: string;
  baseSha: string | null;
  pull: GatePullRequest;
  invalid: boolean;
  unresolved: boolean;
}

const completeNodes = (connection: unknown): unknown[] | null => {
  if (
    !isRecord(connection) ||
    !isRecord(connection.pageInfo) ||
    connection.pageInfo.hasNextPage !== false ||
    !Array.isArray(connection.nodes)
  ) {
    return null;
  }
  return connection.nodes;
};

const labelsFor = (connection: unknown): string[] | null => {
  const nodes = completeNodes(connection);
  if (
    nodes === null ||
    !nodes.every((node) => isRecord(node) && typeof node.name === "string")
  ) {
    return null;
  }
  return nodes.map((node) => (node as { name: string }).name);
};

const currentEntry = (
  entry: Record<string, unknown>,
  pull: Record<string, unknown>,
  main: unknown,
  fullName: string
): boolean =>
  entry.position === 1 &&
  (entry.state === "AWAITING_CHECKS" ||
    entry.state === "MERGEABLE" ||
    entry.state === "LOCKED") &&
  isCommitSha(main) &&
  isRecord(entry.baseCommit) &&
  entry.baseCommit.oid === main &&
  pull.baseRefOid === main &&
  pull.baseRefName === "main" &&
  pull.state === "OPEN" &&
  isRecord(pull.headRepository) &&
  pull.headRepository.nameWithOwner === fullName;

const parseCandidate = (
  entry: unknown,
  main: unknown,
  fullName: string,
  singleton: boolean
): MergeCandidate | null => {
  if (
    !isRecord(entry) ||
    !isRecord(entry.headCommit) ||
    !isCommitSha(entry.headCommit.oid) ||
    !isRecord(entry.pullRequest)
  ) {
    return null;
  }
  const pull = entry.pullRequest;
  if (
    !isCommitSha(pull.headRefOid) ||
    typeof pull.number !== "number" ||
    !Number.isSafeInteger(pull.number) ||
    pull.number < 1
  ) {
    return null;
  }
  const labels = labelsFor(pull.labels);
  const threads = completeNodes(pull.reviewThreads);
  const validThreads =
    threads !== null &&
    threads.every(
      (thread) => isRecord(thread) && typeof thread.isResolved === "boolean"
    );
  return {
    baseSha: isCommitSha(main) ? main : null,
    invalid:
      !singleton ||
      !currentEntry(entry, pull, main, fullName) ||
      labels === null ||
      !validThreads,
    pull: {
      draft: pull.isDraft !== false,
      labels: labels ?? [],
      number: pull.number,
    },
    pullSha: pull.headRefOid,
    sha: entry.headCommit.oid,
    unresolved:
      pull.reviewDecision === "CHANGES_REQUESTED" ||
      (threads?.some(
        (thread) => isRecord(thread) && thread.isResolved !== true
      ) ??
        true),
  };
};

/**
 * The first rollout accepts one live queue entrant only. No branch-name
 * convention or commit association is treated as group membership.
 */
export const mergeCandidates = (
  repository: unknown,
  fullName: string,
  policy: MainQueuePolicy
): MergeCandidate[] => {
  if (!isRecord(repository) || !isRecord(repository.mergeQueue)) {
    return [];
  }
  const queue = repository.mergeQueue;
  const entries = completeNodes(queue.entries);
  if (entries === null) {
    return [];
  }
  const main =
    isRecord(repository.ref) && isRecord(repository.ref.target)
      ? repository.ref.target.oid
      : null;
  const singleton =
    entries.length === 1 && policy.kind === "enabled" && policy.singleton;
  return entries.flatMap((entry) => {
    // An explicit null is a valid waiting entry. It still counts against the
    // singleton policy, but cannot establish a generated commit's identity.
    if (isRecord(entry) && entry.headCommit === null) {
      const pull = entry.pullRequest;
      if (
        !isRecord(pull) ||
        !isCommitSha(pull.headRefOid) ||
        typeof pull.number !== "number" ||
        !Number.isSafeInteger(pull.number) ||
        pull.number < 1
      ) {
        throw new Error("The waiting queue entry identity is incomplete");
      }
      return [];
    }
    const candidate = parseCandidate(entry, main, fullName, singleton);
    if (candidate === null) {
      throw new Error("The live queue candidate identity is incomplete");
    }
    return [candidate];
  });
};

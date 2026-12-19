import { isRecord } from "../github-response.ts";
import { isCommitSha } from "./check-run.ts";
import type { MainQueuePolicy } from "./queue-rules.ts";
import type { GatePullRequest } from "./verdict.ts";

export interface MergeCandidate {
  sha: string;
  pullSha: string;
  baseSha: string | null;
  pull: GatePullRequest;
  failedChecks: readonly string[];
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
  return Array.from(connection.nodes, (node: unknown) => node);
};

const namedNode = (node: unknown): node is { name: string } =>
  isRecord(node) && typeof node.name === "string";

const labelsFor = (connection: unknown): string[] | null => {
  const nodes = completeNodes(connection);
  if (nodes === null || !nodes.every(namedNode)) {
    return null;
  }
  return nodes.map((node) => node.name);
};

interface QueueMember {
  base: string | null;
  candidate: string | null;
  head: string;
  number: number;
}

const revision = (value: unknown): string | null =>
  isCommitSha(value) ? value : null;

const parseMember = (entry: unknown) => {
  if (!isRecord(entry)) {
    throw new Error("The live queue candidate identity is incomplete");
  }
  const pull = entry.pullRequest;
  const waiting = entry.headCommit === null;
  const candidate = isRecord(entry.headCommit)
    ? revision(entry.headCommit.oid)
    : null;
  if (
    (!waiting && candidate === null) ||
    !isRecord(pull) ||
    !isCommitSha(pull.headRefOid) ||
    typeof pull.number !== "number" ||
    !Number.isSafeInteger(pull.number) ||
    pull.number < 1
  ) {
    throw new Error(
      waiting
        ? "The waiting queue entry identity is incomplete"
        : "The live queue candidate identity is incomplete"
    );
  }
  const member: QueueMember = {
    base: isRecord(entry.baseCommit) ? revision(entry.baseCommit.oid) : null,
    candidate,
    head: pull.headRefOid,
    number: pull.number,
  };
  return { entry, member, pull };
};

const parseCandidate = (
  { entry, member, pull }: ReturnType<typeof parseMember>,
  main: string | null,
  fullName: string,
  policy: MainQueuePolicy,
  live: number
): MergeCandidate[] => {
  // A waiting entrant has no generated commit and cannot bind a SHA. Under a
  // singleton policy it does not change what the live entrant builds.
  if (member.candidate === null) {
    return [];
  }
  const labels = labelsFor(pull.labels);
  const threads = completeNodes(pull.reviewThreads);
  const validThreads =
    threads !== null &&
    threads.every(
      (thread) => isRecord(thread) && typeof thread.isResolved === "boolean"
    );
  // Derive the verdict and its explanation from the same predicates.
  const checks = {
    "entry-base": member.base !== null && member.base === main,
    "entry-count": live === 1,
    labels: labels !== null,
    main: main !== null,
    open: pull.state === "OPEN",
    position: entry.position === 1,
    "queue-policy": policy.kind === "enabled" && policy.singleton,
    repository:
      isRecord(pull.headRepository) &&
      pull.headRepository.nameWithOwner === fullName,
    state:
      entry.state === "AWAITING_CHECKS" ||
      entry.state === "MERGEABLE" ||
      entry.state === "LOCKED",
    target: pull.baseRefName === "main",
    threads: validThreads,
  };
  const failedChecks = Object.entries(checks)
    .filter(([, pass]) => !pass)
    .map(([name]) => name);
  return [
    {
      baseSha: main,
      failedChecks,
      pull: {
        draft: pull.isDraft !== false,
        labels: labels ?? [],
        number: member.number,
      },
      pullSha: member.head,
      sha: member.candidate,
      unresolved:
        pull.reviewDecision === "CHANGES_REQUESTED" ||
        (threads?.some(
          (thread) => isRecord(thread) && thread.isResolved !== true
        ) ??
          true),
    },
  ];
};

/**
 * The gate accepts one live (built) queue entrant at position one. Waiting
 * entrants without a generated commit may queue behind it. No branch-name
 * convention or commit association is treated as group membership.
 */
export const inspectMergeQueue = (
  repository: unknown,
  fullName: string,
  policy: MainQueuePolicy
) => {
  const main =
    isRecord(repository) &&
    isRecord(repository.ref) &&
    isRecord(repository.ref.target)
      ? revision(repository.ref.target.oid)
      : null;
  const entries =
    isRecord(repository) && isRecord(repository.mergeQueue)
      ? completeNodes(repository.mergeQueue.entries)
      : null;
  const parsed = (entries ?? []).map(parseMember);
  const live = parsed.filter(({ member }) => member.candidate !== null).length;
  return {
    candidates: parsed.flatMap((entry) =>
      parseCandidate(entry, main, fullName, policy, live)
    ),
    main,
    members: parsed.map(({ member }) => member),
  };
};

export const mergeCandidates = (
  repository: unknown,
  fullName: string,
  policy: MainQueuePolicy
): MergeCandidate[] =>
  inspectMergeQueue(repository, fullName, policy).candidates;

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
  /**
   * A valid stacked entry that cannot land yet: it is built behind the live
   * entrant, or it is first but its pull request still targets the merged
   * layer's branch. It waits rather than fails (FOR-150).
   */
  behind: boolean;
  /**
   * Set when the queue read returned a well-formed first page of review
   * threads and GitHub reports more. The entry stays failed on `threads` and
   * unresolved until a complete read of that pull request's threads replaces
   * both.
   */
  moreThreads?: true;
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

const reviewThread = (thread: unknown): boolean =>
  isRecord(thread) && typeof thread.isResolved === "boolean";

/** A well-formed page of review threads that GitHub says is not the last. */
const hasMoreThreads = (connection: unknown): boolean =>
  isRecord(connection) &&
  isRecord(connection.pageInfo) &&
  connection.pageInfo.hasNextPage === true &&
  Array.isArray(connection.nodes) &&
  connection.nodes.every(reviewThread);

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

/** Where a built entry sits in the chain of generated commits. */
interface ChainLink {
  /** The base this entry must be built on: `main` first, then the prior candidate. */
  expectedBase: string | null;
  index: number;
  /** The head branch of the prior layer's pull request, for stacked targets. */
  priorHeadRef: string | null;
  /** Every built entry is contiguous from position one and chained. */
  whole: boolean;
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

/**
 * A stacked layer targets the branch of the layer below it. Once that layer
 * lands, GitHub retargets it to main; until then a first entry waits.
 */
const targetFor = (baseRefName: unknown, link: ChainLink) => {
  const target = typeof baseRefName === "string" ? baseRefName : null;
  const awaitingRetarget =
    link.index === 0 && target !== null && target !== "main";
  return {
    awaitingRetarget,
    targetOk:
      target === "main" ||
      awaitingRetarget ||
      (target !== null && target === link.priorHeadRef),
  };
};

const parseCandidate = (
  { entry, member, pull }: ReturnType<typeof parseMember>,
  main: string | null,
  fullName: string,
  policy: MainQueuePolicy,
  link: ChainLink | undefined
): MergeCandidate[] => {
  // A waiting entrant has no generated commit and cannot bind a SHA. Under a
  // singleton policy it does not change what the built entries contain.
  if (member.candidate === null || link === undefined) {
    return [];
  }
  const { awaitingRetarget, targetOk } = targetFor(pull.baseRefName, link);
  const labels = labelsFor(pull.labels);
  const threads = completeNodes(pull.reviewThreads);
  const validThreads = threads !== null && threads.every(reviewThread);
  // Derive the verdict and its explanation from the same predicates.
  const checks = {
    "entry-base": member.base !== null && member.base === link.expectedBase,
    "entry-chain": link.whole,
    labels: labels !== null,
    main: main !== null,
    open: pull.state === "OPEN",
    position: entry.position === link.index + 1,
    "queue-policy": policy.kind === "enabled" && policy.singleton,
    repository:
      isRecord(pull.headRepository) &&
      pull.headRepository.nameWithOwner === fullName,
    state:
      entry.state === "AWAITING_CHECKS" ||
      entry.state === "MERGEABLE" ||
      entry.state === "LOCKED",
    target: targetOk,
    threads: validThreads,
  };
  const failedChecks = Object.entries(checks)
    .filter(([, pass]) => !pass)
    .map(([name]) => name);
  return [
    {
      baseSha: main,
      behind: link.index > 0 || awaitingRetarget,
      failedChecks,
      ...(hasMoreThreads(pull.reviewThreads) ? { moreThreads: true } : {}),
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

const positionOf = (entry: unknown): number =>
  isRecord(entry) &&
  typeof entry.position === "number" &&
  Number.isSafeInteger(entry.position)
    ? entry.position
    : Number.NaN;

/**
 * Built entries form one chain: the first is built on `main` and each later
 * one on the candidate before it, as GitHub builds a queued stack. Any gap or
 * break leaves the whole chain invalid, so every built entry fails closed.
 * While a landed layer is still listed, main is that layer's candidate: the
 * chain is anchored there and the layers above it keep waiting behind it.
 */
const chainLinks = (
  parsed: readonly ReturnType<typeof parseMember>[],
  main: string | null
): Map<ReturnType<typeof parseMember>, ChainLink> => {
  const built = parsed
    .filter(({ member }) => member.candidate !== null)
    .toSorted(
      (left, right) => positionOf(left.entry) - positionOf(right.entry)
    );
  const landed = built.some(({ member }) => member.candidate === main);
  const expected = built.map((item, index) => {
    if (index > 0) {
      return built[index - 1]?.member.candidate ?? null;
    }
    return landed ? item.member.base : main;
  });
  const whole =
    main !== null &&
    built.every(
      ({ entry, member }, index) =>
        positionOf(entry) === index + 1 &&
        member.base !== null &&
        member.base === expected[index]
    );
  return new Map(
    built.map((item, index) => {
      const prior = built[index - 1]?.pull;
      return [
        item,
        {
          expectedBase: expected[index] ?? null,
          index,
          priorHeadRef:
            isRecord(prior) && typeof prior.headRefName === "string"
              ? prior.headRefName
              : null,
          whole,
        },
      ];
    })
  );
};

/**
 * The gate lands the first built entry. Later built entries of a queued stack,
 * and waiting entrants without a generated commit, queue behind it. No
 * branch-name convention or commit association is treated as group
 * membership: only GitHub's queue order and generated bases are.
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
  const links = chainLinks(parsed, main);
  return {
    candidates: parsed.flatMap((entry) =>
      parseCandidate(entry, main, fullName, policy, links.get(entry))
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

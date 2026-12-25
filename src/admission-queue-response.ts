import { FORGE_ADMISSION_POLICY } from "./forge-admission-policy.ts";
import { isHeld } from "./gate-service/verdict.ts";
import { commit, flag, isRecord, record, text } from "./github-response.ts";

const completeNodes = (value: unknown): Record<string, unknown>[] => {
  if (
    !isRecord(value) ||
    !isRecord(value.pageInfo) ||
    value.pageInfo.hasNextPage !== false ||
    !Array.isArray(value.nodes) ||
    value.nodes.length > 100 ||
    !value.nodes.every(isRecord)
  ) {
    throw new Error("admission-list-incomplete");
  }
  return value.nodes;
};

const isReviewDecision = (
  value: unknown
): value is null | "APPROVED" | "CHANGES_REQUESTED" | "REVIEW_REQUIRED" =>
  value === null ||
  value === "APPROVED" ||
  value === "CHANGES_REQUESTED" ||
  value === "REVIEW_REQUIRED";

const queueEntries = (queue: unknown) => {
  if (queue === null) {
    return [];
  }
  const entries = completeNodes(record(queue, "queue").entries);
  return entries.map((entry) => {
    const pull = record(entry.pullRequest, "queue.pullRequest");
    if (!Number.isSafeInteger(pull.number) || Number(pull.number) < 1) {
      throw new Error("admission-queue-unreadable");
    }
    const candidateBase =
      entry.baseCommit === null
        ? null
        : commit(
            record(entry.baseCommit, "queue.baseCommit").oid,
            "queue.baseCommit.oid"
          );
    const candidateHead =
      entry.headCommit === null
        ? null
        : commit(
            record(entry.headCommit, "queue.headCommit").oid,
            "queue.headCommit.oid"
          );
    return {
      candidateBase,
      candidateHead,
      id: text(entry.id, "queue.id"),
      number: Number(pull.number),
    };
  });
};

const subjectReady = (pull: Record<string, unknown>, tip: string) => {
  const labels = completeNodes(pull.labels).map((label) =>
    text(label.name, "label.name")
  );
  const threads = completeNodes(pull.reviewThreads).map((thread) =>
    flag(thread.isResolved, "thread.isResolved")
  );
  const { reviewDecision } = pull;
  if (!isReviewDecision(reviewDecision)) {
    throw new Error("admission-queue-unreadable");
  }
  return (
    !flag(pull.isDraft, "pull.isDraft") &&
    pull.baseRefName === "main" &&
    pull.baseRefOid === tip &&
    !isHeld(
      { draft: false, labels, number: 0 },
      FORGE_ADMISSION_POLICY.holdLabel
    ) &&
    threads.every(Boolean) &&
    reviewDecision !== "CHANGES_REQUESTED" &&
    reviewDecision !== "REVIEW_REQUIRED"
  );
};

const ownQueueEntry = (
  entries: ReturnType<typeof queueEntries>,
  number: number,
  raw: unknown
) => {
  const own = entries.filter((entry) => entry.number === number);
  const ids = own.map((entry) => entry.id);
  const matches =
    raw === null
      ? ids.length === 0
      : isRecord(raw) &&
        typeof raw.id === "string" &&
        raw.id.length > 0 &&
        ids.length === 1 &&
        raw.id === ids[0];
  if (ids.length > 1 || !matches) {
    throw new Error("admission-queue-inconsistent");
  }
  return {
    candidateBase: own[0]?.candidateBase ?? null,
    candidateHead: own[0]?.candidateHead ?? null,
    queueEntryId: ids[0] ?? null,
  };
};

/** Validates complete queue membership independently of mutation acceptance. */
export const parseAdmissionQueue = (body: unknown, number: number) => {
  const repo = record(
    record(record(body, "response").data, "data").repository,
    "repository"
  );
  const pull = record(repo.pullRequest, "pullRequest");
  if (
    repo.nameWithOwner !== FORGE_ADMISSION_POLICY.repository ||
    pull.number !== number ||
    !("mergeQueue" in repo) ||
    !("mergeQueueEntry" in pull)
  ) {
    throw new Error("admission-queue-unreadable");
  }
  const tip = commit(
    record(record(repo.ref, "ref").target, "ref.target").oid,
    "ref.target.oid"
  );
  const entries = queueEntries(repo.mergeQueue);
  const own = ownQueueEntry(entries, number, pull.mergeQueueEntry);
  if (new Set(entries.map((entry) => entry.id)).size !== entries.length) {
    throw new Error("admission-queue-inconsistent");
  }
  const merged = flag(pull.merged, "pull.merged");
  if (
    (pull.state !== "OPEN" &&
      pull.state !== "CLOSED" &&
      pull.state !== "MERGED") ||
    merged !== (pull.state === "MERGED")
  ) {
    throw new Error("admission-queue-unreadable");
  }
  const mergeCommit =
    pull.mergeCommit === null
      ? null
      : commit(
          record(pull.mergeCommit, "pull.mergeCommit").oid,
          "pull.mergeCommit.oid"
        );
  if (merged && mergeCommit === null) {
    throw new Error("admission-merge-unreadable");
  }
  commit(pull.baseRefOid, "pull.baseRefOid");
  return {
    base: tip,
    baseRef: text(pull.baseRefName, "pull.baseRefName"),
    candidateBase: own.candidateBase,
    candidateHead: own.candidateHead,
    head: commit(pull.headRefOid, "pull.headRefOid"),
    id: text(pull.id, "pull.id"),
    mergeCommit,
    merged,
    queueEnabled: repo.mergeQueue !== null,
    queueEntryId: own.queueEntryId,
    queued: own.queueEntryId !== null,
    subjectReady:
      pull.state === "OPEN" &&
      subjectReady(pull, tip) &&
      entries.every((entry) => entry.number === number),
  };
};

import type {
  AdmissionObservation,
  AdmissionRehearsalPolicy,
} from "./admission-rehearsal-types.ts";
import { admissionVerification } from "./admission-verification.ts";
import { digest } from "./check-config.ts";
import { isLiteralTrue } from "./evidence-validation-primitives.ts";
import { isRecord } from "./github-response.ts";
import {
  parsePullRequest,
  parseReviewThreadPage,
} from "./parse-github-pull-request.ts";

const SHA = /^[a-f0-9]{40}$/u;
const instant = (value: unknown): value is string =>
  typeof value === "string" && Number.isFinite(Date.parse(value));

const isReviewDecision = (
  value: unknown
): value is null | "APPROVED" | "CHANGES_REQUESTED" | "REVIEW_REQUIRED" =>
  value === null ||
  value === "APPROVED" ||
  value === "CHANGES_REQUESTED" ||
  value === "REVIEW_REQUIRED";

const requireSource = (
  observation: AdmissionObservation,
  head: string,
  base: string
): void => {
  if (
    !observation.source?.reference ||
    ![
      "public-unauthenticated-get",
      "authenticated-read-only",
      "brokered-read-with-writer-grants",
    ].includes(observation.source.access)
  ) {
    throw new Error("observation-source-unavailable");
  }
  if (!instant(observation.observedAt) || !SHA.test(base) || !SHA.test(head)) {
    throw new Error("observation-invalid");
  }
};

const reviewPassed = (
  review: AdmissionObservation["review"],
  head: string,
  base: string
): boolean =>
  review !== null &&
  review.head === head &&
  review.base === base &&
  typeof review.reference === "string" &&
  review.reference.trim().length > 0 &&
  isLiteralTrue(review.independent) &&
  isLiteralTrue(review.complete) &&
  review.verdict === "passed";

const threadFacts = (
  observation: AdmissionObservation,
  head: string,
  base: string,
  number: number,
  repository: string
) => {
  const capture = observation.threads;
  if (
    !capture ||
    !capture.reference ||
    !instant(capture.observedAt) ||
    !["authenticated-read-only", "brokered-read-with-writer-grants"].includes(
      capture.access
    )
  ) {
    throw new Error("threads-unavailable");
  }
  const root = capture.body;
  const repo =
    isRecord(root) && isRecord(root.data) && isRecord(root.data.repository)
      ? root.data.repository
      : null;
  const pull = repo && isRecord(repo.pullRequest) ? repo.pullRequest : null;
  if (
    !pull ||
    repo?.nameWithOwner !== repository ||
    pull.number !== number ||
    pull.headRefOid !== head ||
    pull.baseRefOid !== base
  ) {
    throw new Error("threads-revision-mismatch");
  }
  const { reviewDecision } = pull;
  if (!isReviewDecision(reviewDecision)) {
    throw new Error("threads-review-state-unavailable");
  }
  const parsed = parseReviewThreadPage(root);
  if (parsed.nextCursor !== null) {
    throw new Error("threads-incomplete");
  }
  return {
    reviewDecision,
    threads: parsed.threads
      .map((t) => ({ id: t.id, resolved: t.isResolved }))
      .toSorted((a, b) => a.id.localeCompare(b.id)),
  };
};

/** Composes existing parsers and the production status/hold decision, without I/O. */
export const observeAdmission = (
  observation: AdmissionObservation,
  policy: AdmissionRehearsalPolicy
) => {
  const pull = parsePullRequest(observation.pullRequest);
  const reasons: string[] = [];
  const head = pull.head.sha;
  const base = observation.baseTip;
  requireSource(observation, head, base);
  if (
    pull.base.repositoryName !== policy.repository ||
    pull.head.repositoryId !== pull.base.repositoryId
  ) {
    reasons.push("repository-mismatch");
  }
  if (pull.state !== "open" || pull.merged) {
    reasons.push("not-open");
  }
  if (pull.mergeable !== true) {
    reasons.push("mergeability-unavailable");
  }
  if (pull.base.sha !== base || observation.mergeBase !== base) {
    reasons.push("base-refresh-required");
  }
  const {
    gateId,
    peers,
    statusIdentity,
    reasons: verificationReasons,
  } = admissionVerification(observation, policy, pull);
  reasons.push(...verificationReasons);
  const { review } = observation;
  if (!reviewPassed(review, head, base)) {
    reasons.push("independent-review-unavailable");
  }
  let threads: ReturnType<typeof threadFacts> | null = null;
  try {
    threads = threadFacts(
      observation,
      head,
      base,
      pull.number,
      policy.repository
    );
  } catch (error) {
    reasons.push(
      error instanceof Error && error.message.startsWith("threads-")
        ? error.message
        : "threads-unavailable"
    );
  }
  if (threads?.threads.some((t) => !t.resolved) === true) {
    reasons.push("review-thread-unresolved");
  }
  if (
    threads?.reviewDecision === "CHANGES_REQUESTED" ||
    threads?.reviewDecision === "REVIEW_REQUIRED"
  ) {
    reasons.push("native-review-blocked");
  }
  const facts = {
    base,
    gateId,
    mergeBase: observation.mergeBase,
    peers,
    pull,
    review,
    status: statusIdentity,
    threads,
  };
  return {
    base,
    baseRef: pull.base.ref,
    head,
    headRef: pull.head.ref,
    identity: digest(JSON.stringify(facts)),
    pullRequest: pull.number,
    reasons,
  };
};

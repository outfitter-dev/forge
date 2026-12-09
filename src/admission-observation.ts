import type {
  AdmissionObservation,
  AdmissionRehearsalPolicy,
} from "./admission-rehearsal-types.ts";
import { digest } from "./check-config.ts";
import { judgeStatuses, parseStatuses } from "./gate-service/status.ts";
import { decide, headPullRequests } from "./gate-service/verdict.ts";
import { isRecord } from "./github-response.ts";
import {
  parsePullRequest,
  parseReviewThreadPage,
} from "./parse-github-pull-request.ts";

const SHA = /^[a-f0-9]{40}$/u;
const instant = (value: unknown): value is string =>
  typeof value === "string" && Number.isFinite(Date.parse(value));

/** Current Forge App output must describe the very Buildkite status selected. */
const signedGate = (
  raw: unknown,
  head: string,
  target: string | null,
  statusTime: string,
  appId: number
) => {
  if (!Array.isArray(raw)) {
    return null;
  }
  const candidates = raw.filter(
    (c) =>
      isRecord(c) &&
      isRecord(c.app) &&
      c.app.id === appId &&
      c.name === "Forge gate" &&
      c.head_sha === head
  );
  if (
    candidates.some((c) => !Number.isSafeInteger(c.id) || c.id <= 0) ||
    new Set(candidates.map((c) => c.id)).size !== candidates.length
  ) {
    return null;
  }
  const checks = candidates.toSorted((a, b) => Number(b.id) - Number(a.id));
  const [check] = checks;
  return check &&
    typeof target === "string" &&
    check.external_id === `status:${head}` &&
    check.status === "completed" &&
    check.conclusion === "success" &&
    check.details_url === target &&
    instant(check.completed_at) &&
    Date.parse(check.completed_at) >= Date.parse(statusTime)
    ? check.id
    : null;
};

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
  review.independent === true &&
  review.complete === true &&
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
  if (
    ![null, "APPROVED", "CHANGES_REQUESTED", "REVIEW_REQUIRED"].includes(
      pull.reviewDecision as string | null
    )
  ) {
    throw new Error("threads-review-state-unavailable");
  }
  const parsed = parseReviewThreadPage(root);
  if (parsed.nextCursor !== null) {
    throw new Error("threads-incomplete");
  }
  return {
    reviewDecision: pull.reviewDecision,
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
  const status = judgeStatuses(
    parseStatuses(observation.statuses),
    policy.buildkite
  );
  const peers = headPullRequests(
    observation.headPullRequests,
    policy.repository,
    head
  );
  if (!peers.some((p) => p.number === pull.number)) {
    reasons.push("head-membership-unavailable");
  }
  let statusIdentity: unknown = null;
  let gateId: number | null = null;
  if (status.kind === "report") {
    reasons.push(
      ...decide(
        status.outcome,
        [
          ...peers,
          {
            draft: pull.draft,
            labels: pull.labels.map((label) => label.name),
            number: pull.number,
          },
        ],
        policy.holdLabel
      ).blockers
    );
    statusIdentity = status.status;
    gateId = signedGate(
      observation.checkRuns,
      head,
      status.status.targetUrl,
      status.status.createdAt,
      policy.forgeAppId
    );
    if (gateId === null) {
      reasons.push("current-signed-gate-unavailable");
    }
  } else {
    reasons.push(status.reason);
  }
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
  if (threads?.threads.some((t) => !t.resolved)) {
    reasons.push("review-thread-unresolved");
  }
  if (
    threads &&
    ["CHANGES_REQUESTED", "REVIEW_REQUIRED"].includes(
      threads.reviewDecision as string
    )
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

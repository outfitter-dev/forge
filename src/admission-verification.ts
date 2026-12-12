import type {
  AdmissionObservation,
  AdmissionRehearsalPolicy,
} from "./admission-rehearsal-types.ts";
import { judgeStatuses, parseStatuses } from "./gate-service/status.ts";
import { decide, headPullRequests } from "./gate-service/verdict.ts";
import type { GitHubPullRequest } from "./github-pull-request-types.ts";
import { isRecord } from "./github-response.ts";

const instant = (v: unknown): v is string =>
  typeof v === "string" && Number.isFinite(Date.parse(v));

/** Admission cannot silently discard unknown newer evidence as the display parser does. */
const requireStatuses = (raw: unknown): void => {
  if (
    !Array.isArray(raw) ||
    !raw.every(
      (s) =>
        isRecord(s) &&
        typeof s.context === "string" &&
        (s.state === "pending" ||
          s.state === "success" ||
          s.state === "failure" ||
          s.state === "error") &&
        instant(s.created_at) &&
        isRecord(s.creator) &&
        Number.isSafeInteger(s.creator.id) &&
        Number(s.creator.id) > 0
    )
  ) {
    throw new Error("admission-statuses-malformed");
  }
};

const requirePeers = (raw: unknown, head: string, repository: string): void => {
  if (!Array.isArray(raw)) {
    throw new TypeError("admission-peers-malformed");
  }
  for (const p of raw) {
    if (
      !isRecord(p) ||
      !Number.isSafeInteger(p.number) ||
      Number(p.number) < 1 ||
      (p.state !== "open" && p.state !== "closed")
    ) {
      throw new Error("admission-peers-malformed");
    }
    if (p.state !== "open") {
      continue;
    }
    if (
      !isRecord(p.head) ||
      typeof p.head.sha !== "string" ||
      !isRecord(p.head.repo) ||
      typeof p.head.repo.full_name !== "string"
    ) {
      throw new Error("admission-peers-malformed");
    }
    if (p.head.sha !== head || p.head.repo.full_name !== repository) {
      continue;
    }
    if (
      typeof p.draft !== "boolean" ||
      !Array.isArray(p.labels) ||
      !p.labels.every(
        (label) => isRecord(label) && typeof label.name === "string"
      )
    ) {
      throw new Error("admission-peers-malformed");
    }
  }
};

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
    (c: unknown): c is Record<string, unknown> =>
      isRecord(c) &&
      isRecord(c.app) &&
      c.app.id === appId &&
      c.name === "Forge gate" &&
      c.head_sha === head
  );
  const identified = candidates.filter(
    (candidate): candidate is Record<string, unknown> & { id: number } =>
      typeof candidate.id === "number"
  );
  if (
    identified.length !== candidates.length ||
    identified.some((c) => !Number.isSafeInteger(c.id) || c.id <= 0) ||
    new Set(identified.map((c) => c.id)).size !== identified.length
  ) {
    return null;
  }
  const [check] = identified.toSorted((a, b) => b.id - a.id);
  return check !== undefined &&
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

export const admissionVerification = (
  observation: AdmissionObservation,
  policy: AdmissionRehearsalPolicy,
  pull: GitHubPullRequest
) => {
  try {
    requireStatuses(observation.statuses);
    requirePeers(
      observation.headPullRequests,
      pull.head.sha,
      policy.repository
    );
  } catch (error) {
    const code =
      error instanceof Error &&
      ["admission-statuses-malformed", "admission-peers-malformed"].includes(
        error.message
      )
        ? error.message
        : "admission-verification-unreadable";
    return { gateId: null, peers: [], reasons: [code], statusIdentity: null };
  }
  const status = judgeStatuses(
    parseStatuses(observation.statuses),
    policy.buildkite
  );
  const peers = headPullRequests(
    observation.headPullRequests,
    policy.repository,
    pull.head.sha
  );
  const reasons: string[] = [];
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
      pull.head.sha,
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
  return { gateId, peers, reasons, statusIdentity };
};

/** Uses the same trusted aggregate and App binding for terminal merge-commit readback. */
export const admissionCommitVerification = (
  statuses: unknown,
  checks: unknown,
  head: string,
  policy: AdmissionRehearsalPolicy
): "passed" | "pending" | "failed" | "unavailable" => {
  requireStatuses(statuses);
  const status = judgeStatuses(parseStatuses(statuses), policy.buildkite);
  if (status.kind === "ignore") {
    return status.reason === "status-pending" ? "pending" : "unavailable";
  }
  if (status.outcome !== "passed") {
    return "failed";
  }
  return signedGate(
    checks,
    head,
    status.status.targetUrl,
    status.status.createdAt,
    policy.forgeAppId
  ) === null
    ? "unavailable"
    : "passed";
};

import { observeAdmission } from "./admission-observation.ts";
import type {
  AdmissionRehearsalDecision,
  AdmissionRehearsalInput,
  AdmissionRehearsalPolicy,
  RehearsalLayer,
} from "./admission-rehearsal-types.ts";
import { digest } from "./check-config.ts";
import { isRecord } from "./github-response.ts";

const validDelivery = (value: unknown): boolean =>
  value === null ||
  (isRecord(value) &&
    typeof value.id === "string" &&
    value.id.length > 0 &&
    typeof value.head === "string" &&
    /^[a-f0-9]{40}$/u.test(value.head) &&
    typeof value.base === "string" &&
    /^[a-f0-9]{40}$/u.test(value.base));

const interval = (before: string | undefined, after: string): number | null => {
  const value = Date.parse(after) - Date.parse(before ?? "");
  return Number.isFinite(value) ? value : null;
};

const captureWindow = (
  subject: AdmissionRehearsalInput["subjects"][number]
): RehearsalLayer["threadCapture"] => ({
  access: [
    subject.before.threads?.access,
    subject.after.threads?.access,
  ].filter((s): s is NonNullable<typeof s> => s !== undefined),
  afterDelayMs: subject.after.threads
    ? interval(subject.after.observedAt, subject.after.threads.observedAt)
    : null,
  afterObservedAt: subject.after.threads?.observedAt ?? null,
  afterReference: subject.after.threads?.reference ?? null,
  beforeAgeMs: interval(
    subject.before.threads?.observedAt,
    subject.before.observedAt
  ),
  beforeObservedAt: subject.before.threads?.observedAt ?? null,
  beforeReference: subject.before.threads?.reference ?? null,
});

const layer = (
  subject: AdmissionRehearsalInput["subjects"][number],
  policy: AdmissionRehearsalPolicy
): RehearsalLayer => {
  const result: RehearsalLayer = {
    afterIdentity: null,
    base: null,
    baseRef: null,
    beforeIdentity: null,
    eligible: false,
    head: null,
    headRef: null,
    observationSources: [subject.before.source, subject.after.source].map(
      (source) => ({ ...source })
    ),
    observationWindow: {
      after: subject.after.observedAt,
      before: subject.before.observedAt,
    },
    pullRequest: subject.pullRequest,
    reasons: [],
    reviewReferences: [
      subject.before.review?.reference,
      subject.after.review?.reference,
    ].filter((s): s is string => s !== undefined),
    threadCapture: captureWindow(subject),
  };
  try {
    const before = observeAdmission(subject.before, policy);
    const after = observeAdmission(subject.after, policy);
    Object.assign(result, {
      afterIdentity: after.identity,
      base: after.base,
      baseRef: after.baseRef,
      beforeIdentity: before.identity,
      head: after.head,
      headRef: after.headRef,
    });
    result.reasons.push(...before.reasons, ...after.reasons);
    if (
      before.pullRequest !== subject.pullRequest ||
      after.pullRequest !== subject.pullRequest
    ) {
      result.reasons.push("subject-mismatch");
    }
    if (before.head !== after.head) {
      result.reasons.push("head-changed");
    }
    if (before.base !== after.base || before.baseRef !== after.baseRef) {
      result.reasons.push("base-changed");
    }
    if (before.identity !== after.identity) {
      result.reasons.push("observations-changed");
    }
    if (
      Date.parse(subject.after.observedAt) <
      Date.parse(subject.before.observedAt)
    ) {
      result.reasons.push("observation-clock-regressed");
    }
    if (
      (result.threadCapture.beforeAgeMs ?? -1) < 0 ||
      (result.threadCapture.afterDelayMs ?? -1) < 0
    ) {
      result.reasons.push("thread-capture-window-mismatch");
    }
  } catch {
    result.reasons.push("observation-unreadable");
  }
  result.reasons = [...new Set(result.reasons)];
  result.eligible = result.reasons.length === 0;
  return result;
};

const contextReasons = (
  input: AdmissionRehearsalInput,
  first: RehearsalLayer | undefined
): string[] => {
  const reasons: string[] = [];
  if (typeof input.paused !== "boolean") {
    reasons.push("operator-state-unavailable");
  }
  if (!validDelivery(input.delivery)) {
    reasons.push("delivery-invalid");
  }
  if (
    input.delivery &&
    (input.delivery.head !== first?.head || input.delivery.base !== first?.base)
  ) {
    reasons.push("stale-delivery");
  }
  if (input.paused) {
    reasons.push("operator-paused");
  }
  if (input.progress === "response-uncertain") {
    reasons.push("request-response-unreconciled");
  }
  if (["candidate-pending", "candidate-passed"].includes(input.progress)) {
    reasons.push("merge-result-unconfirmed");
  }
  if (
    ![
      "none",
      "response-uncertain",
      "candidate-pending",
      "candidate-passed",
    ].includes(input.progress)
  ) {
    reasons.push("progress-invalid");
  }
  return reasons;
};

const dispositionFor = (
  input: AdmissionRehearsalInput,
  reasons: string[],
  prefix: number[]
): AdmissionRehearsalDecision["disposition"] => {
  if (input.paused) {
    return "paused";
  }
  if (reasons.includes("stale-delivery")) {
    return "blocked";
  }
  if (input.progress === "response-uncertain") {
    return "reconcile-response";
  }
  if (["candidate-pending", "candidate-passed"].includes(input.progress)) {
    return "await-confirmed-merge";
  }
  return prefix.length ? "would-admit-prefix" : "blocked";
};

/**
 * A report about a bounded observation window, never an admission request.
 * The trusted caller authenticates policy, brokered captures and review records.
 * This operation receives only data and has no network or mutation capability.
 */
export const rehearseAdmission = (
  input: AdmissionRehearsalInput,
  policy: AdmissionRehearsalPolicy
): AdmissionRehearsalDecision => {
  const layers = input.subjects.map((subject) => layer(subject, policy));
  const reasons: string[] = [];
  if (
    input.schemaVersion !== 1 ||
    layers.length === 0 ||
    new Set(layers.map((p) => p.pullRequest)).size !== layers.length
  ) {
    reasons.push("subjects-invalid");
  }
  const prefix: number[] = [];
  let predecessor: RehearsalLayer | undefined;
  let blocked = false;
  for (const current of layers) {
    const relation =
      predecessor === undefined
        ? current.baseRef === policy.trunk
        : current.baseRef === predecessor.headRef &&
          current.base === predecessor.head;
    if (!relation) {
      current.reasons.push("stack-relation-mismatch");
      reasons.push("stack-relation-mismatch");
    }
    if (blocked) {
      current.reasons.push("prefix-blocked");
    }
    current.eligible = current.reasons.length === 0;
    if (current.eligible) {
      prefix.push(current.pullRequest);
    } else {
      blocked = true;
    }
    predecessor = current;
  }
  const [first] = layers;
  reasons.push(...contextReasons(input, first));
  const eligiblePrefix = reasons.length ? [] : prefix;
  const disposition = dispositionFor(input, reasons, eligiblePrefix);
  const decision = {
    disposition,
    eligiblePrefix,
    kind: "forge-admission-rehearsal" as const,
    landingConfirmed: false as const,
    layers,
    mode: "read-only" as const,
    mutationCapability: false as const,
    reasons,
    schemaVersion: 1 as const,
  };
  return {
    ...decision,
    identity: digest(
      JSON.stringify({ decision, delivery: input.delivery, policy })
    ),
  };
};

import type {
  AdmissionAttempt,
  AdmissionAttemptStore,
  AdmissionControllerDependencies,
  AdmissionControllerPolicy,
  AdmissionControllerResult,
  AdmissionQueueReadback,
} from "./admission-controller-types.ts";
import type { AdmissionRehearsalInput } from "./admission-rehearsal-types.ts";
import { rehearseAdmission } from "./admission-rehearsal.ts";

const hasAdmissionText = (value: string | null | undefined): value is string =>
  typeof value === "string" && value.length > 0;

const result = (
  disposition: AdmissionControllerResult["disposition"],
  reasons: string[],
  attempt: AdmissionAttempt | null = null
): AdmissionControllerResult => ({
  disposition,
  landingConfirmed: disposition === "landed",
  mergeCommit: attempt?.mergeCommit ?? null,
  reasons,
  requestId: attempt?.requestId ?? null,
});

export const isObservationFresh = (
  input: AdmissionRehearsalInput,
  now: number,
  maxAge: number
): boolean =>
  input.subjects.every((subject) =>
    [subject.before, subject.after].every((observation) =>
      [observation.observedAt, observation.threads?.observedAt].every(
        (time) => {
          const age = now - Date.parse(time ?? "");
          return Number.isFinite(age) && age >= 0 && age <= maxAge;
        }
      )
    )
  );

const confirmLanding = async (
  attempt: AdmissionAttempt,
  readback: AdmissionQueueReadback,
  save: (attempt: AdmissionAttempt) => Promise<void>
): Promise<AdmissionControllerResult> => {
  if (
    attempt.candidateHead === null ||
    readback.mergeCommit !== attempt.candidateHead
  ) {
    return result(
      "await-terminal-checks",
      ["landing-candidate-unconfirmed"],
      attempt
    );
  }
  if (readback.terminalChecks !== "passed" || readback.queued) {
    return result("await-terminal-checks", ["landing-unconfirmed"], attempt);
  }
  const landed = {
    ...attempt,
    mergeCommit: readback.mergeCommit,
    phase: "landed" as const,
  };
  await save(landed);
  return result("landed", [], landed);
};

const reconcileQueued = async (
  attempt: AdmissionAttempt,
  readback: AdmissionQueueReadback,
  save: (attempt: AdmissionAttempt) => Promise<void>
): Promise<AdmissionControllerResult> => {
  if (
    (readback.candidateBase !== null &&
      readback.candidateBase !== attempt.base) ||
    (readback.candidateHead !== null && readback.candidateBase !== attempt.base)
  ) {
    const dropped = { ...attempt, phase: "dropped" as const };
    await save(dropped);
    return result("dropped", ["candidate-base-unapproved"], dropped);
  }
  if (
    attempt.candidateHead !== null &&
    readback.candidateHead !== attempt.candidateHead
  ) {
    const dropped = { ...attempt, phase: "dropped" as const };
    await save(dropped);
    return result("dropped", ["candidate-head-changed"], dropped);
  }
  const queued = {
    ...attempt,
    candidateHead: readback.candidateHead,
    phase: "queued" as const,
  };
  await save(queued);
  return result("queued", ["merge-result-unconfirmed"], queued);
};

const reconcile = async (
  attempt: AdmissionAttempt,
  readback: AdmissionQueueReadback,
  baseRef: string,
  save: (attempt: AdmissionAttempt) => Promise<void>
): Promise<AdmissionControllerResult> => {
  if (
    readback.pullRequest !== attempt.pullRequest ||
    readback.baseRef !== baseRef
  ) {
    return result("blocked", ["queue-subject-mismatch"], attempt);
  }
  if (
    attempt.mergeCommit !== null &&
    attempt.mergeCommit !== readback.mergeCommit
  ) {
    return result("blocked", ["landing-readback-contradiction"], attempt);
  }
  if (readback.head !== attempt.head) {
    return result("blocked", ["attempt-head-changed"], attempt);
  }
  if (attempt.phase === "dropped") {
    return result("dropped", ["candidate-dropped"], attempt);
  }
  if (attempt.queueEntryId === null) {
    return result(
      "reconcile-response",
      ["request-acknowledgement-unavailable"],
      attempt
    );
  }
  if (readback.queued && readback.queueEntryId !== attempt.queueEntryId) {
    const dropped = { ...attempt, phase: "dropped" as const };
    await save(dropped);
    return result("dropped", ["queue-entry-replaced"], dropped);
  }
  if (readback.merged) {
    return await confirmLanding(attempt, readback, save);
  }
  if (attempt.phase === "landed") {
    return result("blocked", ["landing-readback-contradiction"], attempt);
  }
  if (readback.queued) {
    return await reconcileQueued(attempt, readback, save);
  }
  if (
    attempt.phase === "queued" &&
    attempt.candidateHead !== null &&
    readback.base === attempt.candidateHead
  ) {
    return result("await-terminal-checks", ["merge-readback-pending"], attempt);
  }
  if (attempt.phase === "queued") {
    const dropped = { ...attempt, phase: "dropped" as const };
    await save(dropped);
    return result("dropped", ["candidate-dropped"], dropped);
  }
  return result("reconcile-response", ["queue-entry-not-yet-visible"], attempt);
};

const assertSendAllowed = async (
  policy: AdmissionControllerPolicy,
  dependencies: AdmissionControllerDependencies,
  input: AdmissionRehearsalInput
): Promise<void> => {
  const control = await dependencies.control();
  if (
    control.paused ||
    !control.live ||
    !isObservationFresh(input, dependencies.now(), policy.maxObservationAgeMs)
  ) {
    throw new Error("Admission held immediately before request");
  }
};

const submitAdmission = async (
  policy: AdmissionControllerPolicy,
  dependencies: AdmissionControllerDependencies,
  store: AdmissionAttemptStore,
  input: AdmissionRehearsalInput
): Promise<AdmissionControllerResult> => {
  const pending: AdmissionAttempt = {
    base: policy.expectedBase,
    candidateHead: null,
    head: policy.expectedHead,
    mergeCommit: null,
    phase: "requesting",
    pullRequest: policy.pullRequest,
    queueEntryId: null,
    repository: policy.repository,
    requestId: crypto.randomUUID(),
    requestedAt: new Date(dependencies.now()).toISOString(),
    schemaVersion: 1,
  };
  let intentStarted = false;
  let mayHaveSent = false;
  let acknowledged: AdmissionAttempt;
  try {
    const receipt = await dependencies.enqueue({
      beforeSend: async () => {
        await assertSendAllowed(policy, dependencies, input);
        // The transport has completed all read-only preflights. Persist before POST.
        intentStarted = true;
        await store.write(pending);
        // Storage can take long enough to expire evidence or the permit.
        await assertSendAllowed(policy, dependencies, input);
        mayHaveSent = true;
      },
      expectedBase: pending.base,
      expectedHeadOid: pending.head,
      pullRequest: policy.pullRequest,
      requestId: pending.requestId,
    });
    if (
      !mayHaveSent ||
      receipt.requestId !== pending.requestId ||
      !receipt.queueEntryId
    ) {
      throw new Error("Admission acknowledgement unavailable");
    }
    acknowledged = {
      ...pending,
      phase: "acknowledged",
      queueEntryId: receipt.queueEntryId,
    };
    await store.write(acknowledged);
  } catch {
    if (!mayHaveSent) {
      if (intentStarted) {
        await store.write({ ...pending, phase: "unsent" });
      }
      return result("blocked", ["admission-not-sent"]);
    }
    await store.write({ ...pending, phase: "uncertain" });
    return result(
      "reconcile-response",
      ["request-response-unreconciled"],
      pending
    );
  }

  return await reconcile(
    acknowledged,
    await dependencies.readQueue(),
    policy.trunk,
    (next) => store.write(next)
  );
};

const queueMatchesPermit = (
  readback: AdmissionQueueReadback,
  policy: AdmissionControllerPolicy
): boolean =>
  readback.pullRequest === policy.pullRequest &&
  readback.head === policy.expectedHead &&
  readback.base === policy.expectedBase &&
  readback.baseRef === policy.trunk &&
  !readback.queued &&
  !readback.merged &&
  readback.admissionRulesSatisfied;

export const namesSingleSubject = (
  input: AdmissionRehearsalInput,
  pullRequest: number
): boolean =>
  input.subjects.length === 1 &&
  input.subjects[0]?.pullRequest === pullRequest &&
  input.progress === "none";

const prepareAdmission = async (
  policy: AdmissionControllerPolicy,
  dependencies: AdmissionControllerDependencies,
  store: AdmissionAttemptStore,
  readback: AdmissionQueueReadback
): Promise<AdmissionControllerResult> => {
  const control = await dependencies.control();
  if (control.paused) {
    return result("paused", ["operator-paused"]);
  }
  if (readback.queued || readback.merged) {
    return result("blocked", ["unowned-queue-or-merge"]);
  }
  const input = await dependencies.observe();
  if (!namesSingleSubject(input, policy.pullRequest)) {
    return result("blocked", ["controller-subject-invalid"]);
  }
  const decision = rehearseAdmission(input, policy);
  const [layer] = decision.layers;
  if (
    decision.disposition !== "would-admit-prefix" ||
    !hasAdmissionText(layer?.head) ||
    !hasAdmissionText(layer?.base)
  ) {
    return result("blocked", [...decision.reasons, ...(layer?.reasons ?? [])]);
  }
  if (
    layer.head !== policy.expectedHead ||
    layer.base !== policy.expectedBase
  ) {
    return result("blocked", ["permit-revision-mismatch"]);
  }
  const latestReadback = await dependencies.readQueue();
  if (!queueMatchesPermit(latestReadback, policy)) {
    return result("blocked", ["queue-or-rules-changed"]);
  }
  const latestControl = await dependencies.control();
  if (latestControl.paused) {
    return result("paused", ["operator-paused"]);
  }
  if (
    !isObservationFresh(input, dependencies.now(), policy.maxObservationAgeMs)
  ) {
    return result("blocked", ["observation-expired"]);
  }
  if (!control.live || !latestControl.live) {
    return result("would-admit", []);
  }
  return await submitAdmission(policy, dependencies, store, input);
};

const validPolicy = (policy: AdmissionControllerPolicy): boolean =>
  Number.isSafeInteger(policy.pullRequest) &&
  policy.pullRequest > 0 &&
  /^[a-f0-9]{40}$/u.test(policy.expectedHead) &&
  /^[a-f0-9]{40}$/u.test(policy.expectedBase) &&
  Number.isFinite(policy.maxObservationAgeMs) &&
  policy.maxObservationAgeMs > 0;

/** One bounded reconciliation. The host owns triggers, isolation and authority. */
export const runAdmissionController = (
  policy: AdmissionControllerPolicy,
  dependencies: AdmissionControllerDependencies
): Promise<AdmissionControllerResult> =>
  dependencies.withLock(
    `${policy.repository}#${policy.pullRequest}`,
    async (store) => {
      if (!validPolicy(policy)) {
        return result("blocked", ["controller-policy-invalid"]);
      }
      const saved = await store.read();
      const attempt = saved?.phase === "unsent" ? null : saved;
      if (
        attempt &&
        (attempt.repository !== policy.repository ||
          attempt.pullRequest !== policy.pullRequest ||
          attempt.head !== policy.expectedHead ||
          attempt.base !== policy.expectedBase)
      ) {
        return result("blocked", ["attempt-subject-mismatch"]);
      }
      const readback = await dependencies.readQueue();
      if (
        readback.pullRequest !== policy.pullRequest ||
        readback.baseRef !== policy.trunk
      ) {
        return result("blocked", ["queue-subject-mismatch"], attempt);
      }
      if (attempt) {
        return await reconcile(attempt, readback, policy.trunk, (next) =>
          store.write(next)
        );
      }
      return await prepareAdmission(policy, dependencies, store, readback);
    }
  );

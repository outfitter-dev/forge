import { firstBackstop } from "./coordinator-backstop.ts";
import type { Backstop } from "./coordinator-backstop.ts";
import type { Decided } from "./gate-reading.ts";
import type { GateJob } from "./gate.ts";
import { verdictFor } from "./verdict.ts";

const COORDINATOR_RETRY_MS = 5000;

export interface CandidateRecord {
  decision: Decided;
  dirty: boolean;
  invalidated: boolean;
  retired: boolean;
  generation: number;
  passed?: Decided;
  confirmationAttempts?: number;
}
export interface PendingWork {
  job: GateJob;
  generation: number;
  pending?: boolean;
  /** Set while the only reason to keep the work is a build that still runs. */
  backstop?: Backstop;
  /** Set until the waiting check is rewritten for a Re-evaluate request. */
  rewrite?: boolean;
}
export interface CoordinatorState {
  version: 1;
  repository?: string;
  generation: number;
  work: Record<string, PendingWork>;
  candidates: Record<string, CandidateRecord>;
}

/** The adapter commits state and its alarm together before acknowledging work. */
export interface CoordinatorStore {
  read: () => CoordinatorState | undefined;
  save: (state: CoordinatorState, alarmAt: number | null) => Promise<void>;
}

export const emptyState = (): CoordinatorState => ({
  candidates: {},
  generation: 0,
  version: 1,
  work: {},
});
export const pendingDecision = (decision: Decided): Decided => ({
  ...decision,
  verdict: verdictFor(["candidate-refresh-pending"]),
});
/**
 * A waiting verdict that no later GitHub event will end: the read behind it
 * was incomplete, so only another read can replace it.
 */
export const needsAnotherRead = (verdict: Decided["verdict"]): boolean =>
  verdict.conclusion === "pending" &&
  verdict.blockers.includes("review-unavailable");
/**
 * A waiting verdict on an ordinary pull request whose build still runs. Its
 * own status event normally ends it, so it is read again only slowly. A
 * queue candidate that waits stays dirty and is read on every alarm instead.
 */
const followsBuild = (decision: Decided): boolean =>
  decision.candidate !== true &&
  decision.verdict.conclusion === "pending" &&
  !needsAnotherRead(decision.verdict);
/** What a waiting check shows, apart from the time it was written. */
export const shownWhileWaiting = (decision: Decided): string =>
  JSON.stringify([decision.verdict, decision.status]);
export const MAX_REMEMBERED_WAITS = 256;
/** Work that the next five-second alarm must attempt. */
export const hasPromptWork = (state: CoordinatorState): boolean =>
  Object.values(state.work).some((work) => work.backstop === undefined) ||
  Object.values(state.candidates).some((candidate) => candidate.dirty);
export const without = (
  work: Record<string, PendingWork>,
  dropped: string
): Record<string, PendingWork> =>
  Object.fromEntries(Object.entries(work).filter(([sha]) => sha !== dropped));
export const affects = (
  job: GateJob,
  sha: string,
  candidate: CandidateRecord
): boolean =>
  job.options.refreshAll === true ||
  job.sha === sha ||
  job.sha === candidate.decision.candidatePullHead ||
  (job.options.refreshPull !== undefined &&
    job.options.refreshPull === candidate.decision.candidatePullNumber);

/** The retained work a delivery leaves, keeping an unused Re-evaluate rewrite. */
export const receivedWork = (
  previous: PendingWork | undefined,
  job: GateJob,
  generation: number
): PendingWork => {
  const rewrite =
    previous?.rewrite === true || job.source.startsWith("github:check_run.");
  return {
    generation,
    job: {
      ...job,
      options: { ...previous?.job.options, ...job.options },
    },
    ...(rewrite ? { rewrite: true } : {}),
  };
};

/**
 * Records what the published decision leaves to do for retained work: a
 * prompt retry, a slow read of a running build, or nothing.
 */
export const markWork = (
  work: PendingWork,
  decision: Decided,
  now: number
): void => {
  work.pending = needsAnotherRead(decision.verdict);
  if (followsBuild(decision)) {
    work.backstop ??= firstBackstop(now);
  } else {
    delete work.backstop;
  }
};

/**
 * Applies a publication to retained work. The last slow read may already have
 * dropped the commit; an incomplete review read still has to be retried.
 */
export const recordPublishedWork = (
  state: CoordinatorState,
  sha: string,
  generation: number,
  decision: Decided,
  now: number
): void => {
  const work = state.work[sha];
  if (work !== undefined && work.generation <= generation) {
    markWork(work, decision, now);
    return;
  }
  if (work === undefined && needsAnotherRead(decision.verdict)) {
    state.work[sha] = {
      generation,
      job: { options: {}, sha, source: "coordinator:retry" },
      pending: true,
    };
  }
};

/** Clears a Re-evaluate rewrite after the evaluation that wrote the check. */
const consumeRewrite = (
  work: PendingWork | undefined,
  generation: number
): void => {
  if (work !== undefined && work.generation === generation) {
    delete work.rewrite;
  }
};

/** Drops finished selected work, keeping a prompt retry or slow read. */
export const finishSelected = (
  state: CoordinatorState,
  selected: [string, PendingWork] | undefined,
  selectedDone: boolean
): void => {
  if (selected === undefined) {
    return;
  }
  if (selectedDone) {
    consumeRewrite(state.work[selected[0]], selected[1].generation);
  }
  if (state.work[selected[0]]?.generation !== selected[1].generation) {
    return;
  }
  const current = state.work[selected[0]];
  state.work = without(state.work, selected[0]);
  if (
    !selectedDone ||
    current?.pending === true ||
    current?.backstop !== undefined
  ) {
    state.work[selected[0]] = current ?? selected[1];
  }
};

/**
 * When the alarm is due and what becomes of the armed prompt retry. A prompt
 * retry that is already armed keeps its time, so deliveries for other commits
 * cannot keep moving it away; a slow read is due at its own time.
 */
export const alarmFor = (
  state: CoordinatorState,
  now: number,
  armed: number | null
): { alarmAt: number | null; retryAt: number | null } => {
  let retryAt: number | null = null;
  if (hasPromptWork(state)) {
    retryAt =
      armed !== null && armed > now ? armed : now + COORDINATOR_RETRY_MS;
  }
  // Prompt work is always attempted first, so an overdue slow read cannot
  // pull the alarm forward while that retry is still owed.
  const promptRetry = Object.values(state.work).some(
    (work) => work.backstop === undefined
  );
  const due = promptRetry
    ? []
    : Object.values(state.work).flatMap((work) =>
        work.backstop === undefined ? [] : [Math.max(work.backstop.at, now)]
      );
  if (retryAt !== null) {
    due.push(retryAt);
  }
  return { alarmAt: due.length === 0 ? null : Math.min(...due), retryAt };
};

/**
 * The retained work an alarm attempts: the oldest that is owed a prompt
 * retry, or else a running build whose slow read is due.
 */
export const retainedWork = (
  state: CoordinatorState,
  now: number
): [string, PendingWork] | undefined => {
  const entries = Object.entries(state.work);
  return (
    entries.find(([, work]) => work.backstop === undefined) ??
    entries.find(
      ([, work]) => work.backstop !== undefined && work.backstop.at <= now
    )
  );
};

/**
 * A commit kept only for the slow read of a running build. That read is a
 * second look, not owed work, so it gives up its place before a delivery is
 * refused.
 */
export const spareWork = (state: CoordinatorState): string | undefined =>
  Object.entries(state.work).find(
    ([, work]) => work.backstop !== undefined
  )?.[0];

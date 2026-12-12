import { setTimeout as delay } from "node:timers/promises";

import type { AdmissionControllerResult } from "./admission-controller-types.ts";

export type AdmissionDisposition = AdmissionControllerResult["disposition"];

export const TERMINAL_ADMISSION_DISPOSITIONS: ReadonlySet<AdmissionDisposition> =
  new Set<AdmissionDisposition>([
    "landed",
    "dropped",
    "blocked",
    "paused",
    "would-admit",
  ]);

export interface AdmissionPollOptions<
  T extends { disposition: AdmissionDisposition },
> {
  maxPolls: number;
  intervalMs: number;
  maxUncertainPolls?: number;
  sleep?: (ms: number) => Promise<void>;
  onPoll?: (poll: number, result: T) => void | Promise<void>;
}

export type AdmissionPollStopReason =
  | "terminal-disposition"
  | "uncertain-limit-reached"
  | "max-polls-reached";

export interface AdmissionPollResult<
  T extends { disposition: AdmissionDisposition },
> {
  polls: number;
  consecutiveUncertainPolls: number;
  stopReason: AdmissionPollStopReason;
  final: T;
  history: T[];
}

const defaultSleep = async (ms: number): Promise<void> => {
  await delay(ms);
};

/**
 * Pure, injectable bounded poll loop for single-PR and stack admission controllers.
 * Stops immediately on terminal dispositions and fails closed after consecutive uncertain reads.
 */
export const pollAdmissionController = async <
  T extends { disposition: AdmissionDisposition },
>(
  run: (poll: number) => Promise<T>,
  options: AdmissionPollOptions<T>
): Promise<AdmissionPollResult<T>> => {
  const { maxPolls, intervalMs } = options;
  const maxUncertainPolls = options.maxUncertainPolls ?? 2;
  const sleep = options.sleep ?? defaultSleep;
  if (!Number.isSafeInteger(maxPolls) || maxPolls < 1) {
    throw new RangeError("admission-poll-max-polls-invalid");
  }
  if (!Number.isFinite(intervalMs) || intervalMs < 0) {
    throw new RangeError("admission-poll-interval-invalid");
  }
  if (!Number.isSafeInteger(maxUncertainPolls) || maxUncertainPolls < 1) {
    throw new RangeError("admission-poll-uncertain-limit-invalid");
  }
  const history: T[] = [];
  const step = async (
    poll: number,
    consecutiveUncertainPolls: number
  ): Promise<AdmissionPollResult<T>> => {
    const current = await run(poll);
    history.push(current);
    await options.onPoll?.(poll, current);
    if (TERMINAL_ADMISSION_DISPOSITIONS.has(current.disposition)) {
      return {
        consecutiveUncertainPolls: 0,
        final: current,
        history,
        polls: poll,
        stopReason: "terminal-disposition",
      };
    }
    const nextUncertain =
      current.disposition === "reconcile-response"
        ? consecutiveUncertainPolls + 1
        : 0;
    if (nextUncertain >= maxUncertainPolls) {
      return {
        consecutiveUncertainPolls: nextUncertain,
        final: current,
        history,
        polls: poll,
        stopReason: "uncertain-limit-reached",
      };
    }
    if (poll >= maxPolls) {
      return {
        consecutiveUncertainPolls: nextUncertain,
        final: current,
        history,
        polls: poll,
        stopReason: "max-polls-reached",
      };
    }
    await sleep(intervalMs);
    return await step(poll + 1, nextUncertain);
  };
  const outcome = await step(1, 0);
  return outcome;
};

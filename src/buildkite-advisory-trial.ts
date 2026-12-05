/* oxlint-disable eslint/no-bitwise -- POSIX permission bits and open flags */
import { constants } from "node:fs";
import { lstat, open, writeFile } from "node:fs/promises";
import path from "node:path";

import { buildkiteUuid, fullCommit } from "./buildkite-job.ts";
import { createBuildkiteStatusPublication } from "./buildkite-status-publication.ts";
import type { BuildkiteStatusTransport } from "./buildkite-status-publication.ts";
import type { GateStatusDocument } from "./buildkite-status-refresh.ts";
import { parseBuildkiteGateReceiptInput } from "./collect-buildkite-gate-receipt.ts";
import type { GateReceiptCollectionInput } from "./collect-buildkite-gate-receipt.ts";
import { isRecord } from "./github-response.ts";

export const TRIAL_REPOSITORY = "outfitter-dev/forge";
export const TRIAL_CONTEXT = "forge/trial/for-73";
const HOLD_LABEL = "forge:hold";

interface TrialInput {
  collection: Omit<GateReceiptCollectionInput, "readToken" | "request">;
  operatorRoot: string;
  policy: string;
  state: string;
  reviewEvidence?: string;
  producerId: number;
  runId: string;
}

const absolute = (value: unknown): value is string =>
  typeof value === "string" && path.isAbsolute(value);
const positive = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

const trialCollection = (value: unknown): TrialInput["collection"] | null => {
  const collection = parseBuildkiteGateReceiptInput(value);
  if (!collection) {
    return null;
  }
  const { admission } = collection;
  const identities = [
    admission.organizationId,
    admission.pipelineId,
    admission.buildId,
    admission.jobId,
    admission.queueId,
  ];
  return collection.organizationSlug === "outfitter" &&
    collection.pipelineSlug === "forge" &&
    admission.repository === TRIAL_REPOSITORY &&
    positive(admission.pullRequest) &&
    fullCommit(admission.head) &&
    fullCommit(admission.base) &&
    identities.every(buildkiteUuid) &&
    positive(collection.buildNumber) &&
    absolute(collection.captureRoot) &&
    absolute(collection.outputRoot)
    ? collection
    : null;
};

const parseTrial = (value: unknown): TrialInput | null => {
  if (!isRecord(value)) {
    return null;
  }
  const { operatorRoot, policy, state, reviewEvidence, producerId, runId } =
    value;
  const collection = trialCollection(value.collection);
  if (
    !collection ||
    !absolute(operatorRoot) ||
    !absolute(policy) ||
    !absolute(state) ||
    (reviewEvidence !== undefined && !absolute(reviewEvidence)) ||
    !positive(producerId) ||
    typeof runId !== "string" ||
    !/^[\w-]{1,64}$/u.test(runId)
  ) {
    return null;
  }
  return {
    collection,
    operatorRoot,
    policy,
    state,
    ...(reviewEvidence === undefined ? {} : { reviewEvidence }),
    producerId,
    runId,
  };
};

/** This operator file is outside candidate checkout and job control. */
export const readBuildkiteAdvisoryTrial = async (
  file: string
): Promise<TrialInput | null> => {
  if (!absolute(file)) {
    return null;
  }
  try {
    const input = await open(
      file,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
    );
    let value: unknown;
    try {
      const info = await input.stat();
      if (
        !info.isFile() ||
        info.uid !== process.getuid?.() ||
        (info.mode & 0o077) !== 0 ||
        info.size > 16_384
      ) {
        return null;
      }
      const bytes = new Uint8Array(16_385);
      const { bytesRead } = await input.read(bytes, 0, bytes.length, 0);
      if (bytesRead > 16_384) {
        return null;
      }
      value = JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(
          bytes.subarray(0, bytesRead)
        )
      );
    } finally {
      await input.close();
    }
    return parseTrial(value);
  } catch {
    return null;
  }
};

interface TrialExecution {
  transport: BuildkiteStatusTransport;
  collect: () => Promise<string | null>;
  evaluate: (receipt: string | null) => Promise<GateStatusDocument | null>;
}

/**
 * One operator uses one protected root per trial. Never clear an attempt
 * reservation automatically, even on failure or an ambiguous delivery.
 */
export const runBuildkiteAdvisoryTrial = async (
  input: TrialInput,
  { collect, evaluate, transport }: TrialExecution
) => {
  try {
    const info = await lstat(input.operatorRoot);
    if (
      !info.isDirectory() ||
      info.uid !== process.getuid?.() ||
      (info.mode & 0o077) !== 0
    ) {
      return { reason: "trial-reservation-unavailable", status: "withheld" };
    }
    await writeFile(
      path.join(input.operatorRoot, "advisory-attempt"),
      `${input.runId}\n`,
      { flag: "wx", mode: 0o600 }
    );
  } catch {
    return {
      reason: "trial-reservation-unavailable",
      status: "withheld",
    } as const;
  }
  const { base, head, pullRequest } = input.collection.admission;
  const targetUrl = `https://buildkite.com/outfitter/forge/builds/${input.collection.buildNumber}`;
  const publisher = createBuildkiteStatusPublication({
    context: TRIAL_CONTEXT,
    head,
    holdLabel: HOLD_LABEL,
    repository: TRIAL_REPOSITORY,
    transport,
  });
  const result = await publisher.refresh({
    evaluate: async (admitted) => {
      if (admitted.base.sha !== base) {
        return null;
      }
      const receipt = await collect();
      const gate = await evaluate(receipt);
      // The advisory trial only authorizes success with a qualified project receipt.
      return receipt === null && gate?.status === "evaluated" && gate.eligible
        ? null
        : gate;
    },
    pullRequest,
    runId: input.runId,
    targetUrl,
  });
  if (result.status !== "published") {
    return result;
  }
  try {
    const latest = await transport.latest();
    if (
      latest?.repository === TRIAL_REPOSITORY &&
      latest.head === head &&
      latest.context === TRIAL_CONTEXT &&
      latest.state === result.state &&
      latest.description === `Forge ${input.runId}: ${result.state}` &&
      latest.targetUrl === targetUrl
    ) {
      return { ...result, readback: "confirmed" } as const;
    }
  } catch {
    // Readback is required evidence and no retry may post another status.
  }
  return { reason: "trial-readback-unconfirmed", status: "withheld" } as const;
};

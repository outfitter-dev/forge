import { randomUUID } from "node:crypto";

import { fullCommit } from "./buildkite-job.ts";
import type {
  AggregateCheckResultsInput,
  CheckResultVerdict,
} from "./check-result-types.ts";
import { aggregateCheckResults } from "./check-results.ts";
import type { CheckReceipt } from "./check-types.ts";

export interface CheckVerdictExecution {
  schemaVersion: 1;
  kind: "forge-check-verdict-execution";
  executionId: string;
  /** Independently pinned by the trusted adapter invoking this source revision. */
  runnerRevision: string;
  runtime: CheckReceipt["runtime"];
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  verdict: CheckResultVerdict;
}

/** Each invocation recomputes the verdict and records its actual local runtime. */
export const runCheckVerdict = (
  input: AggregateCheckResultsInput,
  runnerRevision: string
): CheckVerdictExecution => {
  if (!fullCommit(runnerRevision)) {
    throw new Error("Invalid trusted verdict runner revision");
  }
  const started = performance.now();
  const startedAt = new Date().toISOString();
  const executionId = randomUUID();
  const verdict = aggregateCheckResults(input);
  return {
    durationMs: Math.max(0, performance.now() - started),
    executionId,
    finishedAt: new Date().toISOString(),
    kind: "forge-check-verdict-execution",
    runnerRevision,
    runtime: {
      arch: process.arch,
      bun: Bun.version,
      platform: process.platform,
    },
    schemaVersion: 1,
    startedAt,
    verdict,
  };
};

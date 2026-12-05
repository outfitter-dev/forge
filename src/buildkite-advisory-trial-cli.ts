import {
  readBuildkiteAdvisoryTrial,
  runBuildkiteAdvisoryTrial,
  TRIAL_CONTEXT,
  TRIAL_REPOSITORY,
} from "./buildkite-advisory-trial.ts";
import { collectBuildkiteGateReceipt } from "./collect-buildkite-gate-receipt.ts";
import { githubCommitStatusTransport } from "./github-commit-status-transport.ts";
import { runGate } from "./run-gate.ts";

const run = async () => {
  const [file, ...extra] = Bun.argv.slice(2);
  const githubToken = process.env.FORGE_GITHUB_TOKEN;
  const readToken = process.env.FORGE_BUILDKITE_READ_TOKEN;
  if (
    !file ||
    extra.length > 0 ||
    !githubToken ||
    !readToken ||
    !/^[!-~]+$/u.test(githubToken) ||
    !/^[!-~]+$/u.test(readToken) ||
    Object.keys(process.env).includes("BUN_CONFIG_VERBOSE_FETCH")
  ) {
    return 2;
  }
  const input = await readBuildkiteAdvisoryTrial(file);
  if (!input) {
    return 2;
  }
  const { base, head, pullRequest } = input.collection.admission;
  const transport = githubCommitStatusTransport({
    context: TRIAL_CONTEXT,
    fetch: globalThis.fetch,
    head,
    maxPages: 10,
    maxResponseBytes: 1_048_576,
    producerId: input.producerId,
    repository: TRIAL_REPOSITORY,
    timeoutMs: 15_000,
    token: githubToken,
  });
  const result = await runBuildkiteAdvisoryTrial(input, {
    collect: async () => {
      const collection = await collectBuildkiteGateReceipt({
        ...input.collection,
        readToken,
      });
      console.error(JSON.stringify({ collection }));
      return collection.status === "ready" ? collection.receiptFile : null;
    },
    evaluate: async (receipt) => {
      const gate = await runGate({
        args: [
          "--repository",
          TRIAL_REPOSITORY,
          "--pull-request",
          String(pullRequest),
          "--expected-head",
          head,
          "--expected-base",
          base,
          "--run-id",
          input.runId,
          "--policy",
          input.policy,
          "--state",
          input.state,
          "--output-version",
          "2",
          ...(receipt === null ? [] : ["--receipt", receipt]),
          ...(input.reviewEvidence === undefined
            ? []
            : ["--review-evidence", input.reviewEvidence]),
        ],
        cwd: process.cwd(),
        env: { FORGE_GITHUB_TOKEN: githubToken },
      });
      console.error(
        JSON.stringify({
          gate: gate.status,
          ...(gate.status === "evaluated" ? { eligible: gate.eligible } : {}),
        })
      );
      return gate;
    },
    transport,
  });
  console.log(JSON.stringify(result));
  return result.status === "published" ? 0 : 1;
};

try {
  process.exitCode = await run();
  if (process.exitCode === 2) {
    console.error("Forge refused the advisory trial invocation.");
  }
} catch {
  console.error("Forge could not run the advisory trial.");
  process.exitCode = 2;
}

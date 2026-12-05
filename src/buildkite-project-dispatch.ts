import { lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";

import { runCommand } from "./buildkite-host-dispatch.ts";
import {
  authenticateBuildkiteProjectJob,
  BUILDKITE_PROJECT_OIDC_AUDIENCE,
  buildkiteUuid,
  fullCommit,
} from "./buildkite-job.ts";
import { captureBuildkiteProjectCheck } from "./buildkite-project-capture.ts";
import type { BuildkiteProjectLaunch } from "./buildkite-project-capture.ts";
import { isRecord } from "./github-response.ts";

interface ProjectDispatchPolicy extends Omit<BuildkiteProjectLaunch, "jobId"> {
  agent: string;
  organizationId: string;
  organizationSlug: string;
  pipelineId: string;
  pipelineSlug: string;
  projectQueue: string;
  queueId: string;
}

type Environment = Record<string, string | undefined>;

const absolute = (value: unknown): value is string =>
  typeof value === "string" && path.isAbsolute(value) && !/[:\s]/u.test(value);
const slug = (value: unknown): value is string =>
  typeof value === "string" && /^[\w-]+$/u.test(value);

const readPolicy = async (config: string): Promise<ProjectDispatchPolicy> => {
  const file = await lstat(config);
  // The service selects a fixed root-owned config, never one from a checkout.
  // oxlint-disable-next-line eslint/no-bitwise
  if (!file.isFile() || file.uid !== 0 || (file.mode & 0o022) !== 0) {
    throw new Error("Invalid project host configuration ownership.");
  }
  const value: unknown = JSON.parse(await readFile(config, "utf-8"));
  if (
    !isRecord(value) ||
    value.repository !== "outfitter-dev/forge" ||
    !fullCommit(value.head) ||
    !fullCommit(value.base) ||
    !buildkiteUuid(value.organizationId) ||
    !buildkiteUuid(value.pipelineId) ||
    !buildkiteUuid(value.queueId) ||
    !slug(value.organizationSlug) ||
    !slug(value.pipelineSlug) ||
    !slug(value.projectQueue) ||
    typeof value.timeoutMs !== "number" ||
    ![
      value.agent,
      value.projectRoot,
      value.captureRoot,
      value.launcher,
      value.runner,
      value.toolBin,
    ].every(absolute)
  ) {
    throw new Error("Invalid project host configuration.");
  }
  return value as unknown as ProjectDispatchPolicy;
};

export const runBuildkiteProjectDispatch = async (
  policy: ProjectDispatchPolicy,
  cwd: string,
  env: Environment,
  command = runCommand,
  authenticate = authenticateBuildkiteProjectJob,
  capture = captureBuildkiteProjectCheck
): Promise<number> => {
  const jobId = env.BUILDKITE_JOB_ID;
  const jobToken = env.BUILDKITE_AGENT_ACCESS_TOKEN;
  if (
    !buildkiteUuid(jobId) ||
    !jobToken ||
    Object.keys(env).includes("BUN_CONFIG_VERBOSE_FETCH")
  ) {
    throw new Error("Forge project job inputs are invalid.");
  }
  const agentEnv = {
    BUILDKITE_AGENT_ACCESS_TOKEN: jobToken,
    BUILDKITE_JOB_ID: jobId,
    HOME: cwd,
    PATH: "/usr/bin:/bin",
  };
  const token = await command({
    argv: [
      policy.agent,
      "oidc",
      "request-token",
      "--audience",
      BUILDKITE_PROJECT_OIDC_AUDIENCE,
      "--claim",
      "queue_id,queue_key",
      "--lifetime",
      "120",
      "--skip-redaction",
    ],
    cwd,
    env: agentEnv,
  });
  const identity = await authenticate(policy, jobId, token.trim(), fetch);
  if (
    identity.commit !== policy.head ||
    Date.now() >= identity.expiresAt * 1000
  ) {
    throw new Error("Forge project job does not match the pinned trial.");
  }

  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.on("SIGINT", cancel);
  process.on("SIGTERM", cancel);
  try {
    const result = await capture({ ...policy, jobId }, controller.signal);
    if (result.status !== "captured" || controller.signal.aborted) {
      return 1;
    }
    await command({
      argv: [
        policy.agent,
        "artifact",
        "upload",
        "--upload-skip-symlinks",
        "receipt.json",
      ],
      cwd: path.dirname(result.receiptFile),
      env: agentEnv,
    });
    return controller.signal.aborted ? 1 : result.capture.runnerExitCode;
  } finally {
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
  }
};

if (import.meta.main) {
  try {
    const [config, ...rest] = Bun.argv.slice(2);
    if (!absolute(config) || rest.length > 0) {
      throw new Error("Forge requires an absolute project configuration path.");
    }
    const policy = await readPolicy(config);
    process.exitCode = await runBuildkiteProjectDispatch(
      policy,
      path.dirname(await realpath(config)),
      process.env
    );
  } catch {
    console.error(
      "Forge could not authenticate, capture or upload the project check."
    );
    process.exitCode = 1;
  }
}

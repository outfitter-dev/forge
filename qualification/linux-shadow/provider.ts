import { buildkiteUuid } from "../../src/buildkite-job.ts";
import { digest } from "../../src/check-config.ts";
import type {
  BuildkiteCheckIdentity,
  BuildkiteCheckJob,
} from "../../src/check-result-types.ts";
import { isRecord } from "../../src/github-response.ts";
import { SHADOW_PRODUCER } from "./profile.ts";

export const SHADOW_ORGANIZATION = "01a1c626-8298-4df8-8d9c-e9993c3426a7";
export const SHADOW_CLUSTER = "73ca74b3-93ae-472b-913d-d5799ea8b268";
export const SHADOW_QUEUE = "e913c43d-1522-4f92-949f-28f500de3dc9";

export const approvedShadowPipeline = (
  value: unknown,
  configuration: unknown
): string => {
  if (
    !isRecord(value) ||
    !isRecord(value.provider) ||
    !isRecord(value.provider.settings)
  ) {
    throw new Error("Shadow pipeline lacks provider settings");
  }
  const wanted = {
    build_branches: false,
    build_pull_request_forks: false,
    build_pull_requests: false,
    build_tags: false,
    github_workflow_access_tokens_enabled: false,
    publish_commit_status: false,
    publish_commit_status_per_step: false,
    trigger_mode: "none",
  };
  const { settings } = value.provider;
  const matches = Object.entries(wanted).every(
    ([key, expected]) => settings[key] === expected
  );
  if (
    !buildkiteUuid(value.id) ||
    value.slug !== "forge-shadow" ||
    value.cluster_id !== SHADOW_CLUSTER ||
    value.repository !== "https://github.com/outfitter-dev/forge.git" ||
    !matches ||
    typeof value.configuration !== "string" ||
    JSON.stringify(JSON.parse(value.configuration)) !==
      JSON.stringify(configuration)
  ) {
    throw new Error(
      "Shadow pipeline differs from the independently approved settings"
    );
  }
  return value.id;
};

/** Accepts the Buildkite MCP get_build lightweight shape, not raw REST JSON. */
export const admittedShadowBuild = (
  before: unknown,
  after: unknown,
  head: string
): { id: string; number: number } => {
  if (!isRecord(before) || !isRecord(after)) {
    throw new Error("Shadow build lacks authenticated observations");
  }
  const matches = [
    [before.id, after.id],
    [before.number, after.number],
    [before.commit, head],
    [after.commit, head],
    [before.pipeline_slug, "forge-shadow"],
    [after.pipeline_slug, "forge-shadow"],
    [before.source, "api"],
    [after.source, "api"],
  ].every(([actual, expected]) => actual === expected);
  if (
    !matches ||
    !buildkiteUuid(before.id) ||
    typeof before.number !== "number" ||
    !Number.isSafeInteger(before.number) ||
    before.number < 1
  ) {
    throw new Error("Shadow build changed or differs from the admitted source");
  }
  return { id: before.id, number: before.number };
};

/** Converts authenticated get_job data only after checking the approved step. */
export const normalizeShadowJob = (
  value: unknown,
  expected: BuildkiteCheckIdentity,
  head: string,
  command: string,
  buildUrl: string
): BuildkiteCheckJob => {
  if (!isRecord(value) || !isRecord(value.agent)) {
    throw new Error("Authenticated shadow job lacks provider facts");
  }
  const bindingsMatch = [
    [value.id, expected.jobId],
    [value.type, "script"],
    [value.step_key, expected.stepKey],
    [value.cluster_id, SHADOW_CLUSTER],
    [value.cluster_queue_id, expected.queueId],
    [value.build_url, buildUrl],
    [value.command, command],
    [value.retried, false],
    [value.agent.arch, "amd64"],
    [value.agent.queue, "linux-medium"],
  ].every(([actual, wanted]) => actual === wanted);
  if (
    !bindingsMatch ||
    !buildkiteUuid(value.id) ||
    digest(command) !== expected.launcherDigest ||
    (value.retried_in_job_id !== undefined &&
      value.retried_in_job_id !== null) ||
    typeof value.soft_failed !== "boolean" ||
    typeof value.state !== "string" ||
    !(
      value.exit_status === null ||
      (typeof value.exit_status === "number" &&
        Number.isInteger(value.exit_status))
    ) ||
    typeof value.agent.os_id !== "string" ||
    !value.agent.os_id.startsWith("ubuntu_")
  ) {
    throw new Error(
      "Authenticated shadow job differs from the admitted command or route"
    );
  }
  return {
    ...expected,
    commit: head,
    exitStatus: value.exit_status,
    native: { arch: "x64", os: "linux" },
    producerIdentity: SHADOW_PRODUCER,
    repository: "outfitter-dev/forge",
    retried: false,
    retriedInJobId: null,
    softFailed: value.soft_failed,
    state: value.state,
    type: "script",
  };
};

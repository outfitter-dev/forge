import { readFile } from "node:fs/promises";

import { buildkiteUuid } from "../../src/buildkite-job.ts";
import { BUILDKITE_MAX_RECEIPT_BYTES } from "../../src/buildkite-project-receipt.ts";
import { digest } from "../../src/check-config.ts";
import type { CheckPlanResult } from "../../src/check-plan-types.ts";
import { validCheckCapture } from "../../src/check-result-capture.ts";
import type {
  CheckAttempt,
  CheckResultObservation,
} from "../../src/check-result-types.ts";
import { isRecord } from "../../src/github-response.ts";
import { runCheckVerdict } from "../../src/run-check-verdict.ts";
import { linuxShadowPipeline } from "./pipeline.ts";
import { SHADOW_ROUTE } from "./profile.ts";
import {
  normalizeShadowJob,
  approvedShadowPipeline,
  admittedShadowBuild,
  SHADOW_ORGANIZATION,
  SHADOW_QUEUE,
} from "./provider.ts";

interface ArtifactRead {
  /** Metadata returned by the exact job's artifact listing. */
  metadata: unknown;
  /** Exact bytes downloaded through get_artifact for that metadata ID/job. */
  file: string;
}

export interface ShadowCollection {
  /** Recomputed from protected base bytes/profile outside the artifacts. */
  admission: CheckPlanResult;
  pipeline: unknown;
  buildBefore: unknown;
  buildAfter: unknown;
  /** Current jobs, collected with include_retried_jobs=false. */
  jobsBefore: unknown[];
  jobsAfter: unknown[];
  artifacts: ArtifactRead[];
}

const strings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((entry) => typeof entry === "string");
const validRoute = (value: unknown) =>
  isRecord(value) &&
  typeof value.id === "string" &&
  isRecord(value.toolchainPins) &&
  typeof value.toolchainPins.bun === "string" &&
  typeof value.toolchainProfileDigest === "string" &&
  typeof value.provenanceIdentity === "string" &&
  typeof value.isolationDigest === "string" &&
  typeof value.provenanceDigest === "string";
const validPlannedCheck = (value: unknown) =>
  isRecord(value) &&
  typeof value.id === "string" &&
  strings(value.command) &&
  typeof value.commandDigest === "string" &&
  isRecord(value.requirements) &&
  (value.requirements.os === "linux" || value.requirements.os === "darwin") &&
  (value.requirements.arch === "x64" || value.requirements.arch === "arm64") &&
  Array.isArray(value.requirements.toolchains) &&
  value.requirements.toolchains.every((toolchain) => toolchain === "bun") &&
  typeof value.requirementsDigest === "string" &&
  Array.isArray(value.routes) &&
  value.routes.every(validRoute);
const validPlan = (value: unknown) =>
  isRecord(value) &&
  value.schemaVersion === 1 &&
  (value.kind === "pull-request" || value.kind === "merge-candidate") &&
  [
    "repository",
    "head",
    "base",
    "configDigest",
    "proposedConfigDigest",
    "trustedConfigDigest",
    "policyDigest",
    "policyRevision",
    "identity",
  ].every((key) => typeof value[key] === "string") &&
  Array.isArray(value.checks) &&
  value.checks.every(validPlannedCheck);
const validAdmission = (value: unknown): value is CheckPlanResult =>
  isRecord(value) &&
  (value.status === "ready" ||
    value.status === "policy-change-needed" ||
    value.status === "unavailable") &&
  strings(value.changedChecks) &&
  strings(value.unavailableChecks) &&
  validPlan(value.plan);
const validArtifactRead = (value: unknown): value is ArtifactRead =>
  isRecord(value) && "metadata" in value && typeof value.file === "string";
const validShadowCollection = (value: unknown): value is ShadowCollection =>
  isRecord(value) &&
  validAdmission(value.admission) &&
  "pipeline" in value &&
  "buildBefore" in value &&
  "buildAfter" in value &&
  Array.isArray(value.jobsBefore) &&
  Array.isArray(value.jobsAfter) &&
  Array.isArray(value.artifacts) &&
  value.artifacts.every(validArtifactRead);

const artifactBytes = async (
  artifacts: ArtifactRead[],
  jobId: string,
  artifactPath: string
): Promise<Uint8Array | null> => {
  const matches = artifacts.filter(
    ({ metadata }) =>
      isRecord(metadata) &&
      metadata.job_id === jobId &&
      metadata.path === artifactPath
  );
  if (matches.length === 0) {
    return null;
  }
  const [selected] = matches;
  if (
    matches.length !== 1 ||
    selected === undefined ||
    !isRecord(selected.metadata) ||
    !buildkiteUuid(selected.metadata.id) ||
    selected.metadata.state !== "finished"
  ) {
    throw new Error("Shadow artifact identity is ambiguous or incomplete");
  }
  const bytes = await readFile(selected.file);
  if (
    bytes.length < 1 ||
    bytes.length > BUILDKITE_MAX_RECEIPT_BYTES ||
    selected.metadata.file_size !== bytes.length
  ) {
    throw new Error(
      "Shadow artifact bytes differ from the authenticated listing"
    );
  }
  return bytes;
};

/** Authenticated API snapshots remain separate from project-supplied artifacts. */
export const collectShadowChecks = async (
  input: ShadowCollection,
  runnerRevision: string
) => {
  const expected = linuxShadowPipeline(runnerRevision);
  const pipelineId = approvedShadowPipeline(input.pipeline, expected);
  const build = admittedShadowBuild(
    input.buildBefore,
    input.buildAfter,
    input.admission.plan.head
  );
  const buildUrl = `https://api.buildkite.com/v2/organizations/outfitter/pipelines/forge-shadow/builds/${build.number}`;
  const collected = await Promise.all(
    expected.steps.map(async (step) => {
      const checkId = step.key.replace("shadow-", "");
      const jobsBefore = input.jobsBefore.filter(
        (job) => isRecord(job) && job.step_key === step.key
      );
      const jobsAfter = input.jobsAfter.filter(
        (job) => isRecord(job) && job.step_key === step.key
      );
      if (jobsBefore.length === 0 && jobsAfter.length === 0) {
        return null;
      }
      const [job] = jobsBefore;
      if (
        jobsBefore.length !== 1 ||
        jobsAfter.length !== 1 ||
        !isRecord(job) ||
        !buildkiteUuid(job.id)
      ) {
        throw new Error("Shadow current attempt is missing or ambiguous");
      }
      const command = step.command.replaceAll("$$", "$");
      const provider = {
        buildId: build.id,
        buildSource: "api" as const,
        jobId: job.id,
        launcherDigest: digest(command),
        organizationId: SHADOW_ORGANIZATION,
        pipelineId,
        queueId: SHADOW_QUEUE,
        stepKey: step.key,
      };
      const normalized = normalizeShadowJob(
        job,
        provider,
        input.admission.plan.head,
        command,
        buildUrl
      );
      const reread = normalizeShadowJob(
        jobsAfter[0],
        provider,
        input.admission.plan.head,
        command,
        buildUrl
      );
      if (JSON.stringify(normalized) !== JSON.stringify(reread)) {
        throw new Error("Shadow job changed during authenticated collection");
      }
      const [receiptBytes, captureBytes] = await Promise.all([
        artifactBytes(input.artifacts, job.id, `${checkId}/receipt.json`),
        artifactBytes(input.artifacts, job.id, `${checkId}/capture.json`),
      ]);
      const attempt: CheckAttempt = {
        attemptId: job.id,
        checkId,
        planIdentity: input.admission.plan.identity,
        provider,
        routeId: SHADOW_ROUTE,
        runnerRevision,
        state: "current",
      };
      const capture: unknown =
        captureBytes === null
          ? null
          : JSON.parse(
              new TextDecoder("utf-8", { fatal: true }).decode(captureBytes)
            );
      if (capture !== null && !validCheckCapture(capture)) {
        throw new Error("Shadow capture is malformed");
      }
      const observation: CheckResultObservation = {
        attemptId: job.id,
        capture,
        checkId,
        job: normalized,
        receiptBytes,
      };
      return { attempt, observation };
    })
  );
  const present = collected.filter((entry) => entry !== null);
  return runCheckVerdict(
    {
      admission: input.admission,
      attempts: present.map(({ attempt }) => attempt),
      observations: present.map(({ observation }) => observation),
    },
    runnerRevision
  );
};

if (import.meta.main) {
  const [file, revision, ...extra] = Bun.argv.slice(2);
  if (file === undefined || revision === undefined || extra.length > 0) {
    throw new Error(
      "Usage: bun qualification/linux-shadow/collect.ts <authenticated-collection.json> <trusted-runner-sha>"
    );
  }
  const parsed: unknown = JSON.parse(await readFile(file, "utf-8"));
  if (!validShadowCollection(parsed)) {
    throw new Error("Authenticated shadow collection is malformed");
  }
  console.log(JSON.stringify(await collectShadowChecks(parsed, revision)));
}

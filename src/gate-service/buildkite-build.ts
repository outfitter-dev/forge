import { isRecord } from "../github-response.ts";

/** The one pipeline and keyed step whose result Forge reports. */
export interface BuildkitePolicy {
  organizationSlug: string;
  pipelineId: string;
  pipelineSlug: string;
  repository: string;
  stepKey: string;
}

export interface BuildkiteJob {
  exitStatus: number | null;
  finishedAt: string | null;
  id: string;
  retried: boolean;
  state: string;
  stepKey: string | null;
  type: string;
  webUrl: string | null;
}

export interface BuildkiteBuild {
  commit: string;
  finishedAt: string | null;
  id: string;
  jobs: BuildkiteJob[];
  number: number;
  pipelineId: string;
  pipelineSlug: string;
  pullRequest: {
    base: string | null;
    id: number;
    repository: string | null;
  } | null;
  source: string;
  state: string;
  webUrl: string;
}

const text = (value: unknown): string | null =>
  typeof value === "string" ? value : null;

const parseJob = (value: unknown): BuildkiteJob | null => {
  if (
    !isRecord(value) ||
    typeof value.id !== "string" ||
    typeof value.type !== "string"
  ) {
    return null;
  }
  return {
    exitStatus:
      typeof value.exit_status === "number" ? value.exit_status : null,
    finishedAt: text(value.finished_at),
    id: value.id,
    retried: value.retried === true,
    state: text(value.state) ?? "unknown",
    stepKey: text(value.step_key),
    type: value.type,
    webUrl: text(value.web_url),
  };
};

const parsePullRequest = (value: unknown): BuildkiteBuild["pullRequest"] => {
  if (
    !isRecord(value) ||
    typeof value.id !== "string" ||
    !/^[1-9][0-9]*$/u.test(value.id)
  ) {
    return null;
  }
  return {
    base: text(value.base),
    id: Number(value.id),
    repository: text(value.repository),
  };
};

/** Parses the REST build record. Returns null for any shape Forge does not expect. */
export const parseBuildkiteBuild = (value: unknown): BuildkiteBuild | null => {
  if (
    !isRecord(value) ||
    !isRecord(value.pipeline) ||
    !Array.isArray(value.jobs)
  ) {
    return null;
  }
  const jobs = value.jobs.map(parseJob);
  if (
    typeof value.id !== "string" ||
    typeof value.number !== "number" ||
    typeof value.commit !== "string" ||
    typeof value.source !== "string" ||
    typeof value.state !== "string" ||
    typeof value.web_url !== "string" ||
    typeof value.pipeline.id !== "string" ||
    typeof value.pipeline.slug !== "string" ||
    jobs.some((job) => job === null)
  ) {
    return null;
  }
  return {
    commit: value.commit,
    finishedAt: text(value.finished_at),
    id: value.id,
    jobs: jobs.filter((job): job is BuildkiteJob => job !== null),
    number: value.number,
    pipelineId: value.pipeline.id,
    pipelineSlug: value.pipeline.slug,
    pullRequest: parsePullRequest(value.pull_request),
    source: value.source,
    state: value.state,
    webUrl: value.web_url,
  };
};

export type StepOutcome =
  | "passed"
  | "failed"
  | "canceled"
  | "not-run"
  | "pending";

/** Why Forge will not report on a build at all. */
export type IgnoreReason =
  | "other-pipeline"
  | "not-a-pull-request"
  | "other-repository"
  | "not-webhook-source"
  | "invalid-commit";

export type BuildJudgment =
  | { kind: "ignore"; reason: IgnoreReason }
  | {
      kind: "report";
      commit: string;
      pullRequest: number;
      /** Set when the keyed step's result can't be attributed. */
      problem: "missing-step" | "ambiguous-step" | null;
      job: BuildkiteJob | null;
      outcome: StepOutcome;
    };

const PENDING = new Set([
  "pending",
  "waiting",
  "blocked",
  "limiting",
  "limited",
  "scheduled",
  "assigned",
  "accepted",
  "running",
]);

const stepOutcome = (state: string): StepOutcome => {
  if (state === "passed") {
    return "passed";
  }
  if (state === "failed" || state === "timed_out" || state === "expired") {
    return "failed";
  }
  if (state === "canceled" || state === "canceling") {
    return "canceled";
  }
  if (PENDING.has(state)) {
    return "pending";
  }
  // broken, skipped, waiting_failed, unknown: the step did not produce a result.
  return "not-run";
};

const repositoryMatches = (url: string | null, repository: string): boolean =>
  url !== null &&
  [`https://github.com/${repository}`, `git@github.com:${repository}`].some(
    (prefix) => url === prefix || url === `${prefix}.git`
  );

/**
 * Decides what a build record says about the keyed step, with no I/O.
 *
 * A result counts only when the build belongs to the configured pipeline,
 * was started by the GitHub webhook for a pull request in the configured
 * repository, and has exactly one current (non-retried) script job carrying
 * the step key defined in pipeline settings. Step keys are unique within a
 * build, so pull request code that uploads steps can't claim that key once
 * the settings step holds it.
 */
export const judgeBuild = (
  build: BuildkiteBuild,
  policy: BuildkitePolicy
): BuildJudgment => {
  if (
    build.pipelineId !== policy.pipelineId ||
    build.pipelineSlug !== policy.pipelineSlug
  ) {
    return { kind: "ignore", reason: "other-pipeline" };
  }
  if (build.pullRequest === null) {
    return { kind: "ignore", reason: "not-a-pull-request" };
  }
  if (!repositoryMatches(build.pullRequest.repository, policy.repository)) {
    return { kind: "ignore", reason: "other-repository" };
  }
  if (build.source !== "webhook") {
    return { kind: "ignore", reason: "not-webhook-source" };
  }
  if (!/^[0-9a-f]{40}$/u.test(build.commit)) {
    return { kind: "ignore", reason: "invalid-commit" };
  }
  const keyed = build.jobs.filter(
    (job) =>
      job.type === "script" && job.stepKey === policy.stepKey && !job.retried
  );
  const base = {
    commit: build.commit,
    kind: "report",
    pullRequest: build.pullRequest.id,
  } as const;
  if (keyed.length > 1) {
    return {
      ...base,
      job: null,
      outcome: "not-run",
      problem: "ambiguous-step",
    };
  }
  const [job] = keyed;
  if (job === undefined) {
    const finished = !PENDING.has(build.state);
    return {
      ...base,
      job: null,
      outcome: finished ? "not-run" : "pending",
      problem: "missing-step",
    };
  }
  return { ...base, job, outcome: stepOutcome(job.state), problem: null };
};

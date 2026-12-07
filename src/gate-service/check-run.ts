import type { BuildJudgment, BuildkiteBuild } from "./buildkite-build.ts";

export const CHECK_NAME = "Forge gate";
export const REEVALUATE = "reevaluate";

type Report = Extract<BuildJudgment, { kind: "report" }>;

const TITLES: Record<Report["outcome"], string> = {
  canceled: "Report only: the checks were canceled",
  failed: "Report only: the checks failed",
  "not-run": "Report only: the checks did not run",
  passed: "Report only: the checks passed",
  pending: "Report only: waiting for the checks",
};

const PROBLEMS: Record<NonNullable<Report["problem"]>, string> = {
  "ambiguous-step":
    "More than one current job carries the gate step key, so Forge can't tell which result counts.",
  "missing-step":
    "The build has no job with the gate step key from pipeline settings.",
};

/** The external ID ties a check run back to the build it reports. */
export const externalId = (
  build: Pick<BuildkiteBuild, "number" | "pipelineSlug">
): string => `buildkite:${build.pipelineSlug}:${build.number}`;

export const parseExternalId = (
  value: unknown
): { pipelineSlug: string; buildNumber: number } | null => {
  const match =
    typeof value === "string"
      ? /^buildkite:(?<slug>[a-z0-9-]+):(?<number>[1-9][0-9]*)$/u.exec(value)
      : null;
  const { number, slug } = match?.groups ?? {};
  if (number === undefined || slug === undefined) {
    return null;
  }
  return { buildNumber: Number(number), pipelineSlug: slug };
};

export interface Timing {
  /** When the keyed job (or the build) finished, per Buildkite. */
  finishedAt: string | null;
  now: number;
}

const latency = ({ finishedAt, now }: Timing): number | null => {
  const finished = finishedAt === null ? Number.NaN : Date.parse(finishedAt);
  return Number.isNaN(finished) ? null : Math.max(0, now - finished);
};

/**
 * Renders the report-only check run. The conclusion is always `neutral`
 * until the gate becomes required; the title carries the result.
 */
export const renderCheckRun = (
  judgment: Report,
  build: BuildkiteBuild,
  stepKey: string,
  timing: Timing
): Record<string, unknown> => {
  const ms = latency({
    finishedAt: judgment.job?.finishedAt ?? build.finishedAt,
    now: timing.now,
  });
  const lines = [
    `Buildkite build [#${build.number}](${build.webUrl}) on \`${judgment.commit}\`, step \`${stepKey}\`.`,
    judgment.job === null
      ? null
      : `Job state: \`${judgment.job.state}\`${judgment.job.exitStatus === null ? "" : `, exit status ${judgment.job.exitStatus}`}.`,
    judgment.problem === null ? null : PROBLEMS[judgment.problem],
    ms === null
      ? null
      : `Reported ${(ms / 1000).toFixed(1)}s after the step finished.`,
    "",
    "This check is report-only. It reads the result from Buildkite's build record, not from commit statuses, and does not block merging yet.",
  ].filter((line): line is string => line !== null);
  const pending = judgment.outcome === "pending";
  return {
    actions: [
      {
        description: "Read the Buildkite build again",
        identifier: REEVALUATE,
        label: "Re-evaluate",
      },
    ],
    details_url: judgment.job?.webUrl ?? build.webUrl,
    external_id: externalId(build),
    head_sha: judgment.commit,
    name: CHECK_NAME,
    output: { summary: lines.join("\n"), title: TITLES[judgment.outcome] },
    ...(pending
      ? { status: "in_progress" }
      : {
          completed_at: new Date(timing.now).toISOString(),
          conclusion: "neutral",
          status: "completed",
        }),
  };
};

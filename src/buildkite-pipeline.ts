/** Native Buildkite command steps for the two FOR-38 execution lanes, plus optional deep verification lane. */
export const BUILDKITE_PIPELINE_USAGE =
  "Usage: forge buildkite pipeline --project-queue <queue> --trusted-queue <queue> --head <commit-oid> --base <commit-oid> [--deep-queue <queue>]";
export const BUILDKITE_PROJECT_STEP = "forge-check";
export const BUILDKITE_DEEP_STEP = "forge-deep-check";

const MISSING_HOOK =
  "echo 'Forge Buildkite command hook is required.' >&2; exit 1";

const present = (value: string | undefined): value is string =>
  value !== undefined && value.length > 0;

/**
 * The trusted bootstrap supplies queue names and admitted head/base pins.
 * Host hooks validate identity and own execution.
 */
export const buildkitePipeline = (args: string[]) => {
  const values = new Map<string, string>();
  const flags = new Set([
    "--project-queue",
    "--trusted-queue",
    "--deep-queue",
    "--head",
    "--base",
  ]);
  for (let index = 0; index < args.length; index += 2) {
    const flag = args[index];
    const value = args[index + 1];
    if (
      !present(flag) ||
      !flags.has(flag) ||
      values.has(flag) ||
      !present(value) ||
      !(flag === "--head" || flag === "--base"
        ? /^[\da-f]{40}$/u.test(value)
        : /^[a-zA-Z0-9_-]+$/u.test(value))
    ) {
      return null;
    }
    values.set(flag, value);
  }
  const projectQueue = values.get("--project-queue");
  const trustedQueue = values.get("--trusted-queue");
  const deepQueue = values.get("--deep-queue");
  const head = values.get("--head");
  const base = values.get("--base");
  if (
    !present(projectQueue) ||
    !present(trustedQueue) ||
    !present(head) ||
    !present(base) ||
    projectQueue.toLowerCase() === trustedQueue.toLowerCase() ||
    (deepQueue !== undefined &&
      deepQueue.toLowerCase() === trustedQueue.toLowerCase())
  ) {
    return null;
  }
  const gateDependsOn =
    deepQueue === undefined
      ? [BUILDKITE_PROJECT_STEP]
      : [BUILDKITE_PROJECT_STEP, BUILDKITE_DEEP_STEP];
  return {
    steps: [
      {
        agents: { queue: projectQueue, role: "project" },
        checkout: { skip: true },
        command: MISSING_HOOK,
        env: {
          FORGE_BASE_SHA: base,
          FORGE_BUILDKITE_TASK: "check",
          FORGE_HEAD_SHA: head,
        },
        key: BUILDKITE_PROJECT_STEP,
        label: "Forge check",
      },
      ...(deepQueue === undefined
        ? []
        : [
            {
              agents: { queue: deepQueue, role: "project" },
              checkout: { skip: true },
              command: MISSING_HOOK,
              env: {
                FORGE_BASE_SHA: base,
                FORGE_BUILDKITE_TASK: "deep-check",
                FORGE_HEAD_SHA: head,
              },
              key: BUILDKITE_DEEP_STEP,
              label: "Forge deep check",
            },
          ]),
      {
        agents: { queue: trustedQueue, role: "trusted" },
        allow_dependency_failure: true,
        checkout: { skip: true },
        command: MISSING_HOOK,
        depends_on: gateDependsOn,
        env: {
          FORGE_BASE_SHA: base,
          FORGE_BUILDKITE_TASK: "gate",
          FORGE_HEAD_SHA: head,
        },
        key: "forge-gate",
        label: "Forge gate",
      },
    ],
  };
};

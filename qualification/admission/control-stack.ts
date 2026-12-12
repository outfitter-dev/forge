import { createFileAdmissionStore } from "../../src/admission-attempt-store.ts";
import { createForgeAdmissionGitHub } from "../../src/admission-github.ts";
import { pollAdmissionController } from "../../src/admission-poll.ts";
import { runStackAdmissionController } from "../../src/admission-stack-controller.ts";
import { readTrialStack } from "../../src/admission-trial-authority.ts";
import { FORGE_ADMISSION_POLICY } from "../../src/forge-admission-policy.ts";

const USAGE =
  "Usage: bun qualification/admission/control-stack.ts [--poll] [--max-polls <n>] [--interval-ms <ms>] [--max-uncertain-polls <n>]";

const parsePositiveInt = (raw: string | undefined, flag: string): number => {
  if (raw === undefined || raw.length === 0 || !/^[1-9][0-9]*$/u.test(raw)) {
    throw new TypeError(`Invalid value for ${flag}\n${USAGE}`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) {
    throw new TypeError(`Invalid value for ${flag}\n${USAGE}`);
  }
  return value;
};

const parseNonNegativeInt = (raw: string | undefined, flag: string): number => {
  if (
    raw === undefined ||
    raw.length === 0 ||
    !/^(?:0|[1-9][0-9]*)$/u.test(raw)
  ) {
    throw new TypeError(`Invalid value for ${flag}\n${USAGE}`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) {
    throw new TypeError(`Invalid value for ${flag}\n${USAGE}`);
  }
  return value;
};

const parseArgs = (argv: string[]) => {
  let poll = false;
  let maxPolls = 30;
  let intervalMs = 10_000;
  let maxUncertainPolls = 2;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--poll") {
      poll = true;
      continue;
    }
    if (arg === "--max-polls") {
      maxPolls = parsePositiveInt(argv[index + 1], "--max-polls");
      index += 1;
      continue;
    }
    if (arg === "--interval-ms") {
      intervalMs = parseNonNegativeInt(argv[index + 1], "--interval-ms");
      index += 1;
      continue;
    }
    if (arg === "--max-uncertain-polls") {
      maxUncertainPolls = parsePositiveInt(
        argv[index + 1],
        "--max-uncertain-polls"
      );
      index += 1;
      continue;
    }
    throw new Error(`Unknown argument: ${arg ?? ""}\n${USAGE}`);
  }
  return { intervalMs, maxPolls, maxUncertainPolls, poll };
};

const options = parseArgs(Bun.argv.slice(2));
const { repository } = FORGE_ADMISSION_POLICY;
const directory = process.env.FORGE_ADMISSION_STATE;
const token = process.env.FORGE_ADMISSION_TOKEN;
const stackPath = process.env.FORGE_ADMISSION_STACK;
const stackDigest = process.env.FORGE_ADMISSION_STACK_SHA256;
if (
  directory === undefined ||
  directory.length === 0 ||
  token === undefined ||
  token.length === 0
) {
  throw new Error(
    "A protected state directory and Forge installation token are required"
  );
}

// Re-reading the operator-pinned stack manifest at every boundary makes removal
// or replacement an immediate pause across all layers.
const readManifest = () => readTrialStack(stackPath, stackDigest, Date.now());
const initial = await readManifest();
if (!initial) {
  throw new Error(
    "A valid protected stack manifest (FORGE_ADMISSION_STACK) and SHA-256 digest (FORGE_ADMISSION_STACK_SHA256) are required"
  );
}

const live = process.env.FORGE_ADMISSION_MODE === "named-trial";
const targets = initial.layers.map(
  ({ pullRequest, expectedHead, expectedBase, expectedBaseRef }) => ({
    expectedBase,
    expectedBaseRef,
    expectedHead,
    pullRequest,
  })
);

const runOnce = () =>
  runStackAdmissionController(
    {
      ...FORGE_ADMISSION_POLICY,
      layers: targets,
      maxObservationAgeMs: 30_000,
    },
    {
      async control() {
        const manifest = await readManifest();
        return { live, paused: manifest === null };
      },
      forLayer(layer, index) {
        const readReview = async () => {
          const manifest = await readManifest();
          return manifest?.layers[index]?.review ?? null;
        };
        const github = createForgeAdmissionGitHub({
          allowEnqueue: index === 0 && live,
          pullRequest: layer.pullRequest,
          readReview,
          token,
        });
        return {
          ...github,
          ...(index === 0
            ? {
                control: async () => {
                  const review = await readReview();
                  return {
                    live,
                    paused:
                      review?.head !== layer.expectedHead ||
                      review.base !== layer.expectedBase,
                  };
                },
              }
            : {}),
          withLock:
            index === 0
              ? createFileAdmissionStore({
                  directory,
                  pullRequest: layer.pullRequest,
                  repository,
                })
              : () => Promise.reject(new Error("upper-layer-lock-disallowed")),
        };
      },
      now: Date.now,
    }
  );

if (options.poll) {
  const polled = await pollAdmissionController(runOnce, {
    intervalMs: options.intervalMs,
    maxPolls: options.maxPolls,
    maxUncertainPolls: options.maxUncertainPolls,
  });
  console.log(JSON.stringify(polled));
} else {
  const result = await runOnce();
  console.log(JSON.stringify(result));
}

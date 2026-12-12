import { createFileAdmissionStore } from "../../src/admission-attempt-store.ts";
import { runAdmissionController } from "../../src/admission-controller.ts";
import { createForgeAdmissionGitHub } from "../../src/admission-github.ts";
import { readTrialReview } from "../../src/admission-trial-authority.ts";
import { FORGE_ADMISSION_POLICY } from "../../src/forge-admission-policy.ts";

const SHA = /^[a-f0-9]{40}$/u;
const [number, expectedHead, expectedBase, ...extra] = Bun.argv.slice(2);
const pullRequest = Number(number);
if (
  number === undefined ||
  number.length === 0 ||
  !/^[1-9][0-9]*$/u.test(number) ||
  !Number.isSafeInteger(pullRequest) ||
  expectedHead === undefined ||
  expectedHead.length === 0 ||
  !SHA.test(expectedHead) ||
  expectedBase === undefined ||
  expectedBase.length === 0 ||
  !SHA.test(expectedBase) ||
  extra.length
) {
  throw new Error(
    "Usage: bun qualification/admission/control.ts <PR> <head SHA> <main SHA>"
  );
}

const { repository } = FORGE_ADMISSION_POLICY;
const directory = process.env.FORGE_ADMISSION_STATE;
const token = process.env.FORGE_ADMISSION_TOKEN;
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

// The protected job supplies this digest independently of the permit file.
// Reading again at each control boundary makes removal or replacement a pause.
const readReview = () =>
  readTrialReview(
    pullRequest,
    process.env.FORGE_ADMISSION_PERMIT,
    process.env.FORGE_ADMISSION_PERMIT_SHA256,
    Date.now()
  );
const live = process.env.FORGE_ADMISSION_MODE === "named-trial";
const github = createForgeAdmissionGitHub({
  allowEnqueue: live,
  pullRequest,
  readReview,
  token,
});
const result = await runAdmissionController(
  {
    ...FORGE_ADMISSION_POLICY,
    expectedBase,
    expectedHead,
    maxObservationAgeMs: 30_000,
    pullRequest,
  },
  {
    ...github,
    async control() {
      const review = await readReview();
      return {
        live,
        paused: review?.head !== expectedHead || review.base !== expectedBase,
      };
    },
    now: Date.now,
    withLock: createFileAdmissionStore({ directory, pullRequest, repository }),
  }
);
console.log(
  JSON.stringify({ expectedBase, expectedHead, pullRequest, ...result })
);

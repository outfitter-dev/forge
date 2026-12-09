import { publicAdmissionObservation } from "../../src/public-admission-observation.ts";

const ids = Bun.argv.slice(2).map(Number);
if (
  ids.length < 1 ||
  ids.length > 10 ||
  ids.some((n) => !Number.isSafeInteger(n) || n < 1) ||
  new Set(ids).size !== ids.length
) {
  throw new Error(
    "Usage: bun qualification/admission/observe.ts <PR> [PR ...]"
  );
}
const before = await Promise.all(
  ids.map((id) => publicAdmissionObservation(id))
);
const after = await Promise.all(
  ids.map((id) => publicAdmissionObservation(id))
);
console.log(
  JSON.stringify({
    delivery: null,
    paused: false,
    progress: "none",
    schemaVersion: 1,
    subjects: ids.map((pullRequest, index) => ({
      after: after[index],
      before: before[index],
      pullRequest,
    })),
  })
);

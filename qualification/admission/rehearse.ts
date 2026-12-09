import type { AdmissionRehearsalInput } from "../../src/admission-rehearsal-types.ts";
import { rehearseAdmission } from "../../src/admission-rehearsal.ts";
import { digest } from "../../src/check-config.ts";

const [file, ...extra] = Bun.argv.slice(2);
if (file === undefined || extra.length) {
  throw new Error(
    "Usage: bun qualification/admission/rehearse.ts <protected-observation-pack.json>"
  );
}
let input: unknown;
let inputDigest: string;
try {
  const bytes = await Bun.file(file).bytes();
  inputDigest = digest(bytes);
  input = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
} catch {
  throw new Error("Observation pack unreadable");
}
if (
  typeof input !== "object" ||
  input === null ||
  !("subjects" in input) ||
  !Array.isArray(input.subjects) ||
  input.subjects.length > 10 ||
  !("paused" in input) ||
  typeof input.paused !== "boolean"
) {
  throw new Error("Observation pack malformed");
}
const decision = rehearseAdmission(input as AdmissionRehearsalInput, {
  buildkite: { context: "buildkite/forge-check", creatorId: 157_537_426 },
  forgeAppId: 6_101_844,
  holdLabel: "forge:hold",
  repository: "outfitter-dev/forge",
  trunk: "main",
});
const evaluatedAt = new Date().toISOString();
console.log(
  JSON.stringify({
    decision,
    evaluatedAt,
    executionId: crypto.randomUUID(),
    inputDigest,
    kind: "forge-admission-rehearsal-execution",
    limitations: [
      "Supplied review/thread records require independent caller authentication",
      "Observation-window eligibility is not atomic admission or confirmed landing",
      "Age is diagnostic and uses the operator clock against recorded observation time",
    ],
    observationAgesMs: decision.layers.map((layer) => ({
      afterSnapshotAgeMs:
        Date.parse(evaluatedAt) - Date.parse(layer.observationWindow.after),
      pullRequest: layer.pullRequest,
    })),
  })
);

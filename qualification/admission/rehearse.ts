import type {
  AdmissionObservation,
  AdmissionRehearsalInput,
} from "../../src/admission-rehearsal-types.ts";
import { rehearseAdmission } from "../../src/admission-rehearsal.ts";
import { digest } from "../../src/check-config.ts";
import { FORGE_ADMISSION_POLICY } from "../../src/forge-admission-policy.ts";
import { isRecord } from "../../src/github-response.ts";

const ACCESS = new Set([
  "public-unauthenticated-get",
  "authenticated-read-only",
  "brokered-read-with-writer-grants",
]);
const SHA = /^[a-f0-9]{40}$/u;
const source = (value: unknown) =>
  isRecord(value) &&
  typeof value.access === "string" &&
  ACCESS.has(value.access) &&
  typeof value.reference === "string";
const review = (value: unknown) =>
  value === null ||
  (isRecord(value) &&
    typeof value.head === "string" &&
    typeof value.base === "string" &&
    typeof value.reference === "string" &&
    typeof value.independent === "boolean" &&
    typeof value.complete === "boolean" &&
    typeof value.verdict === "string" &&
    ["passed", "failed", "unavailable"].includes(value.verdict));
const threads = (value: unknown) =>
  value === null ||
  (isRecord(value) &&
    typeof value.reference === "string" &&
    typeof value.observedAt === "string" &&
    (value.access === "authenticated-read-only" ||
      value.access === "brokered-read-with-writer-grants") &&
    "body" in value);
const observation = (value: unknown): value is AdmissionObservation =>
  isRecord(value) &&
  typeof value.observedAt === "string" &&
  source(value.source) &&
  typeof value.baseTip === "string" &&
  typeof value.mergeBase === "string" &&
  review(value.review) &&
  threads(value.threads) &&
  "pullRequest" in value &&
  "statuses" in value &&
  "checkRuns" in value &&
  "headPullRequests" in value;

const admissionInput = (value: unknown): value is AdmissionRehearsalInput =>
  isRecord(value) &&
  value.schemaVersion === 1 &&
  typeof value.paused === "boolean" &&
  typeof value.progress === "string" &&
  [
    "none",
    "response-uncertain",
    "candidate-pending",
    "candidate-passed",
  ].includes(value.progress) &&
  (value.delivery === null ||
    (isRecord(value.delivery) &&
      typeof value.delivery.id === "string" &&
      typeof value.delivery.head === "string" &&
      SHA.test(value.delivery.head) &&
      typeof value.delivery.base === "string" &&
      SHA.test(value.delivery.base))) &&
  Array.isArray(value.subjects) &&
  value.subjects.length <= 10 &&
  value.subjects.every(
    (subject) =>
      isRecord(subject) &&
      Number.isSafeInteger(subject.pullRequest) &&
      Number(subject.pullRequest) > 0 &&
      observation(subject.before) &&
      observation(subject.after)
  );

const [file, ...extra] = Bun.argv.slice(2);
if (file === undefined || extra.length > 0) {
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
if (!admissionInput(input)) {
  throw new Error("Observation pack malformed");
}
const decision = rehearseAdmission(input, FORGE_ADMISSION_POLICY);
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

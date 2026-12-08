import { afterEach, expect, test } from "bun:test";
import { existsSync, rmSync } from "node:fs";

import { buildkitePipeline } from "../src/buildkite-pipeline.ts";
import type {
  EvidencePolicyV2,
  TieredCheckEvidence,
  VerificationTierPolicy,
} from "../src/index.ts";
import {
  evaluateEvidence,
  evaluateTieredChecks,
  normalizeTieredCheckReceipts,
} from "../src/index.ts";
import {
  passingFactsV2,
  passingGroupV2,
  policyV2,
} from "./agent-review-fixtures.ts";
import { fixture, receipt, run } from "./check-fixtures.ts";
import { BASE, REPOSITORY, subject } from "./evidence-fixtures.ts";

const mergeGroupSubject = () => ({
  baseSha: BASE,
  headSha: "c".repeat(40),
  kind: "merge_group" as const,
  repository: REPOSITORY,
});

const roots: string[] = [];
const project = (code?: string) => {
  const root = fixture(code);
  roots.push(root);
  return root;
};
afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { force: true, recursive: true });
  }
});

const tierPolicy = (): VerificationTierPolicy => ({
  checks: [
    {
      id: "rope-check",
      requiredOn: ["pull_request", "merge_group"],
      tier: "static",
    },
    {
      id: "unit-tests",
      requireHermetic: true,
      requiredOn: ["pull_request", "merge_group"],
      tier: "behavioral",
    },
    {
      id: "property-sweep",
      minRuns: 500,
      requireSeed: true,
      requiredOn: ["merge_group", "scheduled"],
      tier: "adversarial",
    },
    {
      id: "diff-mutation",
      minMutationScore: 80,
      requiredOn: ["scheduled"],
      tier: "adversarial",
    },
  ],
});

const policyWithTiers = (): EvidencePolicyV2 => ({
  ...policyV2(),
  verificationTiers: tierPolicy(),
});

const tieredCheck = (
  overrides: Partial<TieredCheckEvidence> & {
    id: string;
    tier: TieredCheckEvidence["tier"];
  }
): TieredCheckEvidence => ({
  durationMs: 420,
  provenance: { ...policyV2().verification, runId: `run-${overrides.id}` },
  sandbox: {
    envKeysDigest: "a".repeat(64),
    isolatedTempRoot: true,
    mode: "hermetic",
    scrubbedEnv: true,
  },
  state: "passed",
  subject: subject(),
  ...overrides,
});

test("PR gate passes when fast static and behavioral tiers pass and deep tiers are scheduled-only", () => {
  const facts = passingFactsV2();
  facts.pullRequest.tieredChecks = [
    tieredCheck({ id: "rope-check", tier: "static" }),
    tieredCheck({ id: "unit-tests", tier: "behavioral" }),
  ];
  const result = evaluateEvidence(facts, policyWithTiers());
  expect(result.status).toBe("evaluated");
  if (result.status !== "evaluated" || result.schemaVersion !== 2) {
    throw new Error("expected v2 evaluation");
  }
  expect(result.eligible).toBe(true);
  expect(result.tieredVerification).toEqual([
    expect.objectContaining({
      conclusion: "success",
      id: "rope-check",
      required: true,
      tier: "static",
    }),
    expect.objectContaining({
      conclusion: "success",
      id: "unit-tests",
      required: true,
      tier: "behavioral",
    }),
    expect.objectContaining({
      conclusion: "not-required",
      id: "property-sweep",
      required: false,
      tier: "adversarial",
    }),
    expect.objectContaining({
      conclusion: "not-required",
      id: "diff-mutation",
      required: false,
      tier: "adversarial",
    }),
  ]);
});

test("missing required PR tier fails closed", () => {
  const facts = passingFactsV2();
  facts.pullRequest.tieredChecks = [
    tieredCheck({ id: "rope-check", tier: "static" }),
  ];
  const result = evaluateEvidence(facts, policyWithTiers());
  expect(result.status).toBe("evaluated");
  if (result.status !== "evaluated" || result.schemaVersion !== 2) {
    throw new Error("expected v2 evaluation");
  }
  expect(result.eligible).toBe(false);
  const testGate = result.gates.find((gate) => gate.name === "test");
  expect(testGate?.conclusion).toBe("failure");
  expect(testGate?.reasons.map((item) => item.code)).toContain(
    "missing-evidence"
  );
});

test("stale subject, wrong tier, non-hermetic sandbox, and incomplete state fail required checks", () => {
  const facts = passingFactsV2();
  facts.pullRequest.tieredChecks = [
    tieredCheck({
      id: "rope-check",
      state: "incomplete",
      subject: { ...subject(), headSha: "d".repeat(40) },
      tier: "behavioral",
    }),
    tieredCheck({
      id: "unit-tests",
      sandbox: {
        envKeysDigest: null,
        isolatedTempRoot: false,
        mode: "inherited",
        scrubbedEnv: false,
      },
      tier: "behavioral",
    }),
  ];
  const result = evaluateEvidence(facts, policyWithTiers());
  expect(result.status).toBe("evaluated");
  if (result.status !== "evaluated" || result.schemaVersion !== 2) {
    throw new Error("expected v2 evaluation");
  }
  expect(result.eligible).toBe(false);
  const lintCodes = result.gates
    .find((gate) => gate.name === "lint")
    ?.reasons.map((item) => item.code);
  expect(lintCodes).toEqual(
    expect.arrayContaining([
      "tier-mismatch",
      "subject-mismatch",
      "check-not-passed",
    ])
  );
  const testCodes = result.gates
    .find((gate) => gate.name === "test")
    ?.reasons.map((item) => item.code);
  expect(testCodes).toContain("sandbox-not-hermetic");
});

test("advisory failure on PR stays observable without blocking merge eligibility", () => {
  const facts = passingFactsV2();
  facts.pullRequest.tieredChecks = [
    tieredCheck({ id: "rope-check", tier: "static" }),
    tieredCheck({ id: "unit-tests", tier: "behavioral" }),
    tieredCheck({
      adversarial: { mutantsKilled: 11, mutantsTotal: 20, mutationScore: 55 },
      id: "diff-mutation",
      state: "failed",
      tier: "adversarial",
    }),
  ];
  const result = evaluateEvidence(facts, policyWithTiers());
  expect(result.status).toBe("evaluated");
  if (result.status !== "evaluated" || result.schemaVersion !== 2) {
    throw new Error("expected v2 evaluation");
  }
  expect(result.eligible).toBe(true);
  const mutation = result.tieredVerification?.find(
    (entry) => entry.id === "diff-mutation"
  );
  expect(mutation?.conclusion).toBe("advisory-fail");
  expect(mutation?.reasons.map((item) => item.code)).toEqual(
    expect.arrayContaining(["check-not-passed", "threshold-not-met"])
  );
});

test("merge_group requires merge_group adversarial tier with seed and minRuns", () => {
  const group = passingGroupV2();
  const [admission] = group.admissions;
  if (!admission) {
    throw new Error("missing admission fixture");
  }
  admission.tieredChecks = [
    tieredCheck({ id: "rope-check", tier: "static" }),
    tieredCheck({ id: "unit-tests", tier: "behavioral" }),
  ];
  group.candidate.tieredChecks = [
    tieredCheck({
      id: "rope-check",
      subject: mergeGroupSubject(),
      tier: "static",
    }),
    tieredCheck({
      id: "unit-tests",
      subject: mergeGroupSubject(),
      tier: "behavioral",
    }),
    tieredCheck({
      adversarial: { runs: 100 },
      id: "property-sweep",
      subject: mergeGroupSubject(),
      tier: "adversarial",
    }),
  ];

  const underThreshold = evaluateEvidence(group, policyWithTiers());
  expect(underThreshold.status).toBe("evaluated");
  if (
    underThreshold.status !== "evaluated" ||
    underThreshold.schemaVersion !== 2
  ) {
    throw new Error("expected v2 evaluation");
  }
  expect(underThreshold.eligible).toBe(false);
  const sweep = underThreshold.tieredVerification?.find(
    (entry) => entry.id === "property-sweep"
  );
  expect(sweep?.reasons.map((item) => item.code)).toEqual([
    "threshold-not-met",
    "threshold-not-met",
  ]);

  group.candidate.tieredChecks[2] = tieredCheck({
    adversarial: { runs: 1000, seed: "0xdeadbeef" },
    id: "property-sweep",
    subject: mergeGroupSubject(),
    tier: "adversarial",
  });
  const passing = evaluateEvidence(group, policyWithTiers());
  expect(passing.status).toBe("evaluated");
  if (passing.status !== "evaluated") {
    throw new Error("expected evaluated");
  }
  expect(passing.eligible).toBe(true);
});

test("scheduled lane enforces mutationScore threshold directly", () => {
  const result = evaluateTieredChecks({
    checks: [
      tieredCheck({
        adversarial: { runs: 500, seed: "seed-1" },
        id: "property-sweep",
        tier: "adversarial",
      }),
      tieredCheck({
        adversarial: { mutantsKilled: 42, mutantsTotal: 50, mutationScore: 84 },
        id: "diff-mutation",
        tier: "adversarial",
      }),
    ],
    lane: "scheduled",
    path: "scheduled.tieredChecks",
    policy: tierPolicy(),
    subject: subject(),
    verificationProducer: policyV2().verification,
  });
  expect(result.eligible).toBe(true);
  expect(result.outcomes.map((item) => [item.id, item.conclusion])).toEqual([
    ["rope-check", "not-required"],
    ["unit-tests", "not-required"],
    ["property-sweep", "success"],
    ["diff-mutation", "success"],
  ]);
});

test("validation rejects invalid adversarial thresholds and duplicate rule IDs", () => {
  const badPolicy = policyWithTiers();
  badPolicy.verificationTiers = {
    checks: [
      { id: "dup", requiredOn: ["pull_request"], tier: "static" },
      { id: "dup", requiredOn: ["pull_request"], tier: "behavioral" },
    ],
  };
  const dupResult = evaluateEvidence(passingFactsV2(), badPolicy);
  expect(dupResult.status).toBe("invalid");

  const badFacts = passingFactsV2();
  badFacts.pullRequest.tieredChecks = [
    tieredCheck({
      adversarial: { mutantsKilled: 12, mutantsTotal: 10 },
      id: "diff-mutation",
      tier: "adversarial",
    }),
  ];
  const killedResult = evaluateEvidence(badFacts, policyWithTiers());
  expect(killedResult.status).toBe("invalid");
});

test("forge check --hermetic scrubs caller secrets, isolates TMPDIR/HOME, records duration and cleans up", () => {
  const root = project(`
    const fs = require("node:fs");
    if (process.env.PRIVATE_TEST_VALUE) process.exit(11);
    if (!process.env.TMPDIR || !process.env.TMPDIR.includes("forge-check-sandbox-")) process.exit(12);
    if (!process.env.HOME || !process.env.HOME.includes("forge-check-sandbox-")) process.exit(13);
    fs.writeFileSync(process.env.TMPDIR + "/probe.txt", "ok");
    console.error("SANDBOX_TMP=" + process.env.TMPDIR);
  `);
  const result = run(root, ["--hermetic"]);
  expect(result.code).toBe(0);
  expect(result.receipt.outcome).toBe("passed");
  expect(result.receipt.durationMs).toBeGreaterThanOrEqual(0);
  expect(result.receipt.sandbox).toEqual({
    envKeysDigest: expect.stringMatching(/^[\da-f]{64}$/u),
    isolatedTempRoot: true,
    mode: "hermetic",
    scrubbedEnv: true,
  });
  expect(result.stdout).not.toContain("environment-secret-marker");
  const match = /SANDBOX_TMP=(?<tmpPath>[^\n]+)/u.exec(result.stderr);
  expect(match?.groups?.tmpPath).toBeTruthy();
  expect(existsSync(match?.groups?.tmpPath ?? "")).toBe(false);
});

test("normalizeTieredCheckReceipts carries durationMs, sandbox, and adversarial metadata", () => {
  const hermeticReceipt = receipt({
    durationMs: 325,
    sandbox: {
      envKeysDigest: "c".repeat(64),
      isolatedTempRoot: true,
      mode: "hermetic",
      scrubbedEnv: true,
    },
  });
  const normalized = normalizeTieredCheckReceipts([hermeticReceipt], {
    checks: [
      {
        adversarial: { runs: 600, seed: "42" },
        checkId: "check",
        id: "property-sweep",
        tier: "adversarial",
      },
    ],
    provenance: policyV2().verification,
    pullRequest: 1,
  });
  expect(normalized.rejected).toEqual([]);
  expect(normalized.checks).toEqual([
    {
      adversarial: { runs: 600, seed: "42" },
      durationMs: 325,
      id: "property-sweep",
      provenance: { ...policyV2().verification, runId: "receipt-1" },
      sandbox: {
        envKeysDigest: "c".repeat(64),
        isolatedTempRoot: true,
        mode: "hermetic",
        scrubbedEnv: true,
      },
      state: "passed",
      subject: subject(),
      tier: "adversarial",
    },
  ]);
});

test("buildkitePipeline supports an optional --deep-queue lane while keeping default graph unchanged", () => {
  const head = "a".repeat(40);
  const base = "b".repeat(40);
  const deep = buildkitePipeline([
    "--project-queue",
    "ci-fast",
    "--deep-queue",
    "ci-deep",
    "--trusted-queue",
    "ci-trusted",
    "--head",
    head,
    "--base",
    base,
  ]);
  expect(deep?.steps.map((step) => step.key)).toEqual([
    "forge-check",
    "forge-deep-check",
    "forge-gate",
  ]);
  expect(deep?.steps[2]?.depends_on).toEqual([
    "forge-check",
    "forge-deep-check",
  ]);
  const sharedTrusted = buildkitePipeline([
    "--project-queue",
    "ci-fast",
    "--deep-queue",
    "ci-trusted",
    "--trusted-queue",
    "ci-trusted",
    "--head",
    head,
    "--base",
    base,
  ]);
  expect(sharedTrusted).toBeNull();
});

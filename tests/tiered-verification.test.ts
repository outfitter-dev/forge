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
import { fixture, receipt, run, runCli } from "./check-fixtures.ts";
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
  expect(
    (["tier-mismatch", "subject-mismatch", "check-not-passed"] as const).every(
      (code) => lintCodes?.includes(code) === true
    )
  ).toBe(true);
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
  const mutationCodes = mutation?.reasons.map((item) => item.code);
  expect(
    (["check-not-passed", "threshold-not-met"] as const).every(
      (code) => mutationCodes?.includes(code) === true
    )
  ).toBe(true);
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

test("scheduled lane enforces mutationScore threshold directly and fails closed on invalid or under-threshold evidence", () => {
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
  expect(result.status).toBe("evaluated");
  if (result.status !== "evaluated") {
    throw new Error("expected evaluated");
  }
  expect(result.eligible).toBe(true);
  expect(result.outcomes.map((item) => [item.id, item.conclusion])).toEqual([
    ["rope-check", "not-required"],
    ["unit-tests", "not-required"],
    ["property-sweep", "success"],
    ["diff-mutation", "success"],
  ]);

  const underScore = evaluateTieredChecks({
    checks: [
      tieredCheck({
        adversarial: { runs: 500, seed: "seed-1" },
        id: "property-sweep",
        tier: "adversarial",
      }),
      tieredCheck({
        adversarial: { mutantsKilled: 30, mutantsTotal: 50, mutationScore: 60 },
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
  expect(underScore.status === "evaluated" && underScore.eligible).toBe(false);

  const nanInput = evaluateTieredChecks({
    checks: [
      tieredCheck({
        adversarial: { runs: Number.NaN, seed: "   " },
        id: "property-sweep",
        tier: "adversarial",
      }),
    ],
    lane: "scheduled",
    path: "scheduled.tieredChecks",
    policy: tierPolicy(),
    subject: subject(),
    verificationProducer: policyV2().verification,
  });
  expect(nanInput.status).toBe("invalid");

  const advisoryOnly = evaluateTieredChecks({
    checks: [],
    lane: "advisory",
    path: "advisory.tieredChecks",
    policy: {
      checks: [{ id: "smoke", requiredOn: [], tier: "adversarial" }],
    },
    subject: subject(),
    verificationProducer: policyV2().verification,
  });
  expect(advisoryOnly.status === "evaluated" && advisoryOnly.eligible).toBe(
    true
  );
});

test("duplicate evidence, producer/runtime mismatch, member admission failure, and v1 rejection fail closed", () => {
  const dupFacts = passingFactsV2();
  dupFacts.pullRequest.tieredChecks = [
    tieredCheck({ id: "rope-check", tier: "static" }),
    tieredCheck({ id: "rope-check", tier: "static" }),
    tieredCheck({
      id: "unit-tests",
      provenance: {
        producer: "wrong:producer",
        runId: "run-bad",
        runtimeFingerprint: "e".repeat(64),
      },
      tier: "behavioral",
    }),
  ];
  const dupEval = evaluateEvidence(dupFacts, policyWithTiers());
  expect(dupEval.status).toBe("evaluated");
  if (dupEval.status !== "evaluated" || dupEval.schemaVersion !== 2) {
    throw new Error("expected v2 evaluation");
  }
  expect(dupEval.eligible).toBe(false);
  expect(
    dupEval.gates
      .find((gate) => gate.name === "lint")
      ?.reasons.map((item) => item.code)
  ).toContain("duplicate-evidence");
  const duplicateCodes = dupEval.gates
    .find((gate) => gate.name === "test")
    ?.reasons.map((item) => item.code);
  expect(
    (["producer-mismatch", "runtime-mismatch"] as const).every(
      (code) => duplicateCodes?.includes(code) === true
    )
  ).toBe(true);

  const failedAdmission = passingGroupV2();
  failedAdmission.candidate.tieredChecks = [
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
      adversarial: { runs: 500, seed: "s" },
      id: "property-sweep",
      subject: mergeGroupSubject(),
      tier: "adversarial",
    }),
  ];
  const admissionEval = evaluateEvidence(failedAdmission, policyWithTiers());
  expect(admissionEval.status).toBe("evaluated");
  if (
    admissionEval.status !== "evaluated" ||
    admissionEval.schemaVersion !== 2
  ) {
    throw new Error("expected v2 evaluation");
  }
  expect(admissionEval.eligible).toBe(false);
  expect(
    admissionEval.tieredVerification?.some(
      (entry) => entry.pullRequest === 1 && entry.conclusion === "failure"
    )
  ).toBe(true);

  const v1Rejected = evaluateEvidence(
    { ...passingFactsV2(), schemaVersion: 1 },
    { ...policyWithTiers(), schemaVersion: 1 }
  );
  expect(v1Rejected.status).toBe("invalid");
});

test("validation rejects invalid adversarial thresholds, inconsistent mutation counts, bad sandbox, and duplicate rule IDs", () => {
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
  expect(evaluateEvidence(badFacts, policyWithTiers()).status).toBe("invalid");

  const inconsistentScore = passingFactsV2();
  inconsistentScore.pullRequest.tieredChecks = [
    tieredCheck({
      adversarial: { mutantsKilled: 0, mutantsTotal: 100, mutationScore: 95 },
      id: "diff-mutation",
      tier: "adversarial",
    }),
  ];
  expect(evaluateEvidence(inconsistentScore, policyWithTiers()).status).toBe(
    "invalid"
  );

  const missingDigestSandbox = passingFactsV2();
  missingDigestSandbox.pullRequest.tieredChecks = [
    tieredCheck({
      id: "unit-tests",
      sandbox: {
        envKeysDigest: null,
        isolatedTempRoot: true,
        mode: "hermetic",
        scrubbedEnv: true,
      },
      tier: "behavioral",
    }),
  ];
  expect(evaluateEvidence(missingDigestSandbox, policyWithTiers()).status).toBe(
    "invalid"
  );
});

test("forge check --hermetic cleans up temp root on failure and rejects duplicate --hermetic", () => {
  const root = project(`
    console.error("FAIL_TMP=" + process.env.TMPDIR);
    process.exit(5);
  `);
  const failed = run(root, ["--hermetic"]);
  expect(failed.code).toBe(1);
  expect(failed.receipt.outcome).toBe("failed");
  expect(failed.receipt.sandbox?.mode).toBe("hermetic");
  const match = /FAIL_TMP=(?<tmpPath>[^\n]+)/u.exec(failed.stderr);
  expect(match?.groups?.tmpPath).toBeTruthy();
  expect(existsSync(match?.groups?.tmpPath ?? "")).toBe(false);

  const dupFlag = runCli(root, ["--hermetic", "--hermetic"]);
  expect(dupFlag.code).toBe(2);
});

test("normalizeTieredCheckReceipts rejects malformed durationMs/sandbox, clones sandbox per check, and strips extra adversarial keys", () => {
  const badDuration = normalizeTieredCheckReceipts(
    [receipt({ durationMs: -5 })],
    {
      checks: [{ checkId: "check", id: "rope-check", tier: "static" }],
      provenance: policyV2().verification,
      pullRequest: 1,
    }
  );
  expect(badDuration.rejected).toEqual([
    { code: "malformed-receipt", index: 0 },
  ]);

  const badSandbox = normalizeTieredCheckReceipts(
    [
      receipt({
        sandbox: {
          envKeysDigest: null,
          isolatedTempRoot: true,
          mode: "hermetic",
          scrubbedEnv: true,
        },
      }),
    ],
    {
      checks: [{ checkId: "check", id: "rope-check", tier: "static" }],
      provenance: policyV2().verification,
      pullRequest: 1,
    }
  );
  expect(badSandbox.rejected).toEqual([
    { code: "malformed-receipt", index: 0 },
  ]);

  const widerAdversarial = {
    extraCallerField: "must-be-stripped",
    runs: 600,
    seed: "42",
  };
  const multi = normalizeTieredCheckReceipts(
    [
      receipt({
        durationMs: 250,
        sandbox: {
          envKeysDigest: "c".repeat(64),
          isolatedTempRoot: true,
          mode: "hermetic",
          scrubbedEnv: true,
        },
      }),
    ],
    {
      checks: [
        { checkId: "check", id: "rope-check", tier: "static" },
        {
          adversarial: widerAdversarial,
          checkId: "check",
          id: "property-sweep",
          tier: "adversarial",
        },
      ],
      provenance: policyV2().verification,
      pullRequest: 1,
    }
  );
  expect(multi.rejected).toEqual([]);
  expect(multi.checks).toHaveLength(2);
  expect(multi.checks[0]?.sandbox).not.toBe(multi.checks[1]?.sandbox);
  expect(Object.keys(multi.checks[1]?.adversarial ?? {})).toEqual([
    "seed",
    "runs",
  ]);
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
  if (result.receipt.sandbox === undefined) {
    throw new Error("Expected a hermetic sandbox receipt");
  }
  expect(result.receipt.sandbox).toEqual({
    envKeysDigest: result.receipt.sandbox.envKeysDigest,
    isolatedTempRoot: true,
    mode: "hermetic",
    scrubbedEnv: true,
  });
  expect(result.receipt.sandbox.envKeysDigest).toMatch(/^[\da-f]{64}$/u);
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

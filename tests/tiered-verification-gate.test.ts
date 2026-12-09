import { afterEach, expect, setDefaultTimeout, test } from "bun:test";

import {
  evaluateEvidence,
  evaluateTieredChecks,
  normalizeTieredCheckReceipts,
} from "../src/index.ts";
import type { EvidencePolicyV2, VerificationTierPolicy } from "../src/index.ts";
import { passingGroupV2, policyV2 } from "./agent-review-fixtures.ts";
import { BASE, REPOSITORY } from "./evidence-fixtures.ts";
import { gatePolicy, receipt, source } from "./gate-fixtures.ts";
import {
  cleanupGateWorkspace,
  evaluated,
  gateArgs,
  issues,
  run,
  workspace,
} from "./gate-test-harness.ts";

setDefaultTimeout(30_000);
afterEach(cleanupGateWorkspace);

const tierPolicy = (): VerificationTierPolicy => ({
  checks: [
    {
      id: "unit-tests",
      requireHermetic: true,
      requiredOn: ["pull_request", "merge_group"],
      tier: "behavioral",
    },
  ],
});

const hermeticPolicy = () =>
  gatePolicy({
    evidence: {
      ...policyV2(),
      verificationTiers: tierPolicy(),
    },
    reviewAdapters: [],
    schemaVersion: 2,
    tieredChecks: [
      {
        checkId: "unit-tests",
        id: "unit-tests",
        tier: "behavioral",
      },
    ],
  });

const hermeticUnitReceipt = () =>
  receipt("unit-tests", {
    sandbox: {
      envKeysDigest: "a".repeat(64),
      isolatedTempRoot: true,
      mode: "hermetic",
      scrubbedEnv: true,
    },
  });

test("forge gate satisfies required PR verification tiers when a mapped hermetic receipt passes", () => {
  const ws = workspace();
  const ran = run(
    ws,
    gateArgs(ws, {
      policy: hermeticPolicy(),
      receipts: [receipt("check"), hermeticUnitReceipt()],
    })
  );
  expect(ran.exitCode).toBe(0);
  const document = evaluated(ran);
  expect(document.eligible).toBe(true);
  expect(document.rejectedReceipts).toEqual([]);
});

test("forge gate blocks when a required PR tier receipt is missing", () => {
  const ws = workspace();
  const ran = run(
    ws,
    gateArgs(ws, {
      policy: hermeticPolicy(),
      receipts: [receipt("check")],
    })
  );
  expect(ran.exitCode).toBe(1);
  const document = evaluated(ran);
  expect(document.eligible).toBe(false);
  expect(
    document.evaluation.gates.find((g) => g.name === "test")?.reasons
  ).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ code: "missing-evidence" }),
    ])
  );
});

test("forge gate blocks when a required hermetic tier receives a non-hermetic receipt", () => {
  const ws = workspace();
  const ran = run(
    ws,
    gateArgs(ws, {
      policy: hermeticPolicy(),
      receipts: [
        receipt("check"),
        receipt("unit-tests", {
          sandbox: {
            envKeysDigest: null,
            isolatedTempRoot: false,
            mode: "inherited",
            scrubbedEnv: false,
          },
        }),
      ],
    })
  );
  expect(ran.exitCode).toBe(1);
  const document = evaluated(ran);
  expect(document.eligible).toBe(false);
  expect(
    document.evaluation.gates.find((g) => g.name === "test")?.reasons
  ).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ code: "sandbox-not-hermetic" }),
    ])
  );
});

test("schemaVersion 1 gate policy rejects tieredChecks", () => {
  const ws = workspace();
  const ran = run(
    ws,
    gateArgs(ws, {
      policy: gatePolicy({
        schemaVersion: 1,
        tieredChecks: [
          { checkId: "unit-tests", id: "unit-tests", tier: "behavioral" },
        ],
      }),
    })
  );
  expect(ran.exitCode).toBe(2);
  expect(issues(ran)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ path: "gatePolicy.tieredChecks" }),
    ])
  );
});

test("normalizeTieredCheckReceipts supports merge_group candidate evaluation and blocks revision mismatches", () => {
  const candidateHead = "c".repeat(40);
  const passingReceipt = receipt("unit-tests", {
    sandbox: {
      envKeysDigest: "b".repeat(64),
      isolatedTempRoot: true,
      mode: "hermetic",
      scrubbedEnv: true,
    },
    sourceAfter: source(candidateHead),
    sourceBefore: source(candidateHead),
  });
  const normalized = normalizeTieredCheckReceipts([passingReceipt], {
    checks: [{ checkId: "unit-tests", id: "unit-tests", tier: "behavioral" }],
    provenance: policyV2().verification,
    subject: { kind: "merge_group" },
  });
  expect(normalized.rejected).toEqual([]);
  expect(normalized.checks[0]?.subject).toEqual({
    baseSha: BASE,
    headSha: candidateHead,
    kind: "merge_group",
    repository: REPOSITORY,
  });

  const policy: EvidencePolicyV2 = {
    ...policyV2(),
    verificationTiers: {
      checks: [
        {
          id: "unit-tests",
          requireHermetic: true,
          requiredOn: ["merge_group"],
          tier: "behavioral",
        },
      ],
    },
  };
  const facts = passingGroupV2();
  facts.candidate.tieredChecks = normalized.checks;
  const okResult = evaluateEvidence(facts, policy);
  expect(okResult.status).toBe("evaluated");
  if (okResult.status === "evaluated") {
    expect(okResult.eligible).toBe(true);
  }

  const staleReceipt = receipt("unit-tests", {
    sandbox: {
      envKeysDigest: "b".repeat(64),
      isolatedTempRoot: true,
      mode: "hermetic",
      scrubbedEnv: true,
    },
    sourceAfter: source("d".repeat(40)),
    sourceBefore: source("d".repeat(40)),
  });
  const staleNormalized = normalizeTieredCheckReceipts([staleReceipt], {
    checks: [{ checkId: "unit-tests", id: "unit-tests", tier: "behavioral" }],
    provenance: policyV2().verification,
    subject: { kind: "merge_group" },
  });
  const staleFacts = passingGroupV2();
  staleFacts.candidate.tieredChecks = staleNormalized.checks;
  const staleResult = evaluateEvidence(staleFacts, policy);
  expect(staleResult.status).toBe("evaluated");
  if (staleResult.status === "evaluated") {
    expect(staleResult.eligible).toBe(false);
    expect(staleResult.gates.find((g) => g.name === "test")?.reasons).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "subject-mismatch" }),
      ])
    );
  }
});

test("evaluateTieredChecks rejects NaN mutationScore and NaN runs on direct scheduled evaluation", () => {
  const scheduledPolicy: VerificationTierPolicy = {
    checks: [
      {
        id: "diff-mutation",
        minMutationScore: 80,
        minRuns: 100,
        requiredOn: ["scheduled"],
        tier: "adversarial",
      },
    ],
  };
  const baseInput = {
    lane: "scheduled" as const,
    path: "scheduled.tieredChecks",
    policy: scheduledPolicy,
    subject: {
      baseSha: BASE,
      headSha: "c".repeat(40),
      kind: "merge_group" as const,
      repository: REPOSITORY,
    },
    verificationProducer: policyV2().verification,
  };
  const nanScore = evaluateTieredChecks({
    ...baseInput,
    checks: [
      {
        adversarial: { mutationScore: Number.NaN, runs: 200 },
        id: "diff-mutation",
        provenance: { ...policyV2().verification, runId: "run-1" },
        state: "passed",
        subject: baseInput.subject,
        tier: "adversarial",
      },
    ],
  });
  expect(nanScore.status).toBe("invalid");
  expect(nanScore.eligible).toBe(false);

  const nanRuns = evaluateTieredChecks({
    ...baseInput,
    checks: [
      {
        adversarial: { mutationScore: 90, runs: Number.NaN },
        id: "diff-mutation",
        provenance: { ...policyV2().verification, runId: "run-2" },
        state: "passed",
        subject: baseInput.subject,
        tier: "adversarial",
      },
    ],
  });
  expect(nanRuns.status).toBe("invalid");
  expect(nanRuns.eligible).toBe(false);
});

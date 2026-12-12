import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import * as fc from "fast-check";

import type { CheckState, ReleaseVersionPolicy } from "../src/index.ts";
import {
  emptyReviewLedgerEntry,
  evaluateEvidence,
  evaluateReleaseVersion,
  readReviewLedger,
  replaceReviewLedger,
} from "../src/index.ts";
import { hasReason } from "./assertion-fixtures.ts";
import { at, passingFacts, policy } from "./evidence-fixtures.ts";

const NON_PASSING_STATES: readonly CheckState[] = [
  "pending",
  "canceled",
  "failed",
  "skipped",
  "incomplete",
  "unknown",
];

const RELEASE_POLICY: ReleaseVersionPolicy = {
  prereleaseTags: [
    { identifier: "alpha", tag: "alpha" },
    { identifier: "beta", tag: "beta" },
    { identifier: "rc", tag: "next" },
  ],
  stableTag: "latest",
};

const semverTupleArb = fc.tuple(
  fc.integer({ max: 20, min: 0 }),
  fc.integer({ max: 20, min: 0 }),
  fc.integer({ max: 20, min: 0 })
);

const sha40Arb = fc.stringMatching(/^[0-9a-f]{40}$/u);

describe("pure evidence evaluator properties", () => {
  test("advisory modelAssessment never overrides any failing verification gate", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("lint" as const, "test" as const, "build" as const),
        fc.constantFrom(...NON_PASSING_STATES),
        fc
          .stringMatching(/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,40}$/u)
          .map((value) => value.trim()),
        (failedGate, state, explanation) => {
          const facts = passingFacts();
          facts.pullRequest.checks = facts.pullRequest.checks.map((check) =>
            check.name === failedGate ? { ...check, state } : check
          );
          facts.modelAssessment = {
            explanation,
            verdict: "pass",
          };
          const result = evaluateEvidence(facts, policy());
          expect(result.status).toBe("evaluated");
          if (result.status !== "evaluated") {
            return;
          }
          expect(result.eligible).toBe(false);
          expect(result.modelAssessment.authority).toBe("advisory");
          const gate = result.gates.find((item) => item.name === failedGate);
          expect(gate?.conclusion).toBe("failure");
          const mergeability = result.gates.find(
            (item) => item.name === "mergeability"
          );
          expect(mergeability?.conclusion).toBe("failure");
        }
      ),
      { numRuns: 60 }
    );
  });

  test("mismatched verification commit headSha always blocks its check and mergeability", () => {
    fc.assert(
      fc.property(
        fc.integer({ max: 2, min: 0 }),
        sha40Arb,
        (checkIndex, otherSha) => {
          const facts = passingFacts();
          const target = at(facts.pullRequest.checks, checkIndex);
          fc.pre(otherSha !== target.subject.headSha);
          target.subject.headSha = otherSha;

          const result = evaluateEvidence(facts, policy());
          expect(result.status).toBe("evaluated");
          if (result.status !== "evaluated") {
            return;
          }
          expect(result.eligible).toBe(false);
          const gate = result.gates.find((item) => item.name === target.name);
          expect(gate?.conclusion).toBe("failure");
          expect(hasReason(gate?.reasons, { code: "subject-mismatch" })).toBe(
            true
          );
        }
      ),
      { numRuns: 60 }
    );
  });
});

const compareSemverTuple = (
  prev: readonly [number, number, number],
  next: readonly [number, number, number]
): number => {
  if (next[0] !== prev[0]) {
    return Math.sign(next[0] - prev[0]);
  }
  if (next[1] !== prev[1]) {
    return Math.sign(next[1] - prev[1]);
  }
  return Math.sign(next[2] - prev[2]);
};

const classifySemverChange = (
  prev: readonly [number, number, number],
  next: readonly [number, number, number]
): "major" | "minor" | "patch" => {
  if (next[0] !== prev[0]) {
    return "major";
  }
  if (next[1] !== prev[1]) {
    return "minor";
  }
  return "patch";
};

describe("release-version progression properties", () => {
  test("strict semver progression classifies major, minor, patch, and rejects regressions", () => {
    fc.assert(
      fc.property(semverTupleArb, semverTupleArb, (prev, next) => {
        const prevStr = `${prev[0]}.${prev[1]}.${prev[2]}`;
        const nextStr = `${next[0]}.${next[1]}.${next[2]}`;
        const decision = evaluateReleaseVersion(
          { previousVersion: prevStr, tag: "latest", version: nextStr },
          RELEASE_POLICY
        );
        const cmp = compareSemverTuple(prev, next);

        if (cmp <= 0) {
          expect(decision.decision).toBe("block");
          expect(decision.diagnostics).toContain("version-not-newer");
        } else {
          expect(decision.decision).toBe("pass");
          expect(decision.change).toBe(classifySemverChange(prev, next));
        }
      }),
      { numRuns: 100 }
    );
  });

  test("prerelease channel tags must match policy and finalization promotes to stable", () => {
    fc.assert(
      fc.property(
        semverTupleArb,
        fc.constantFrom(
          { id: "alpha", tag: "alpha" },
          { id: "beta", tag: "beta" },
          { id: "rc", tag: "next" }
        ),
        fc.integer({ max: 20, min: 0 }),
        (base, channel, preNum) => {
          const core = `${base[0]}.${base[1]}.${base[2]}`;
          const pre = `${core}-${channel.id}.${preNum}`;
          const nextPre = `${core}-${channel.id}.${preNum + 1}`;

          const prePass = evaluateReleaseVersion(
            { previousVersion: pre, tag: channel.tag, version: nextPre },
            RELEASE_POLICY
          );
          expect(prePass.decision).toBe("pass");
          expect(prePass.change).toBe("prerelease");

          const wrongTag = evaluateReleaseVersion(
            { previousVersion: pre, tag: "latest", version: nextPre },
            RELEASE_POLICY
          );
          expect(wrongTag.decision).toBe("block");
          expect(wrongTag.diagnostics).toContain("channel-tag-mismatch");

          const finalize = evaluateReleaseVersion(
            { previousVersion: pre, tag: "latest", version: core },
            RELEASE_POLICY
          );
          expect(finalize.decision).toBe("pass");
          expect(finalize.change).toBe("finalization");
        }
      ),
      { numRuns: 60 }
    );
  });
});

describe("review-ledger CAS validation properties", () => {
  test("sequential CAS writes succeed only against the current entry and reject stale expected snapshots", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(sha40Arb, { maxLength: 5, minLength: 2 }),
        fc.integer({ max: 9999, min: 1 }),
        async (shas, prNumber) => {
          const stateDirectory = await mkdtemp(
            path.join(tmpdir(), "forge-ledger-prop-")
          );
          try {
            const location = {
              directory: stateDirectory,
              pullRequest: prNumber,
              repository: "outfitter-dev/forge",
            };
            const staleCandidateSha = "f".repeat(40);
            let current = emptyReviewLedgerEntry();

            for (const [index, headSha] of shas.entries()) {
              const observedAt = `2026-12-01T00:00:0${index}Z`;
              const next = {
                ...current,
                observedRevision: {
                  baseSha: "a".repeat(40),
                  headSha,
                  observedAt,
                },
              };
              const conflictingCandidate = {
                ...current,
                observedRevision: {
                  baseSha: "a".repeat(40),
                  headSha:
                    headSha === staleCandidateSha
                      ? "e".repeat(40)
                      : staleCandidateSha,
                  observedAt: "2026-12-01T00:00:59Z",
                },
              };
              // oxlint-disable-next-line no-await-in-loop -- Each CAS step depends on the prior stored revision.
              const stored = await replaceReviewLedger(location, current, next);
              expect(stored).toBe("stored");

              // Stale expected entry (prior state) must conflict without overwriting.
              // oxlint-disable-next-line no-await-in-loop -- Verify conflict immediately after each sequential CAS write.
              const staleAttempt = await replaceReviewLedger(
                location,
                current,
                conflictingCandidate
              );
              expect(staleAttempt).toBe("conflict");

              // oxlint-disable-next-line no-await-in-loop -- Read back the newly persisted entry before advancing.
              const readBack = await readReviewLedger({
                ...location,
                now: "2026-12-01T00:01:00Z",
              });
              expect(readBack.observedRevision?.headSha).toBe(headSha);
              expect(readBack.observedRevision?.observedAt).toBe(observedAt);
              current = readBack;
            }
          } finally {
            await rm(stateDirectory, { force: true, recursive: true });
          }
        }
      ),
      { numRuns: 20 }
    );
  });
});

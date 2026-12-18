import { readFileSync } from "node:fs";

import {
  evaluateGeneratedReleaseDiff,
  generatedReleaseDiffPolicyDigest,
} from "../../src/index.ts";
import type { GeneratedReleaseDiffPolicy } from "../../src/index.ts";
import { evaluateCandidate } from "./evaluate.ts";
import type { TrialResult } from "./evaluate.ts";
import {
  changesets,
  commits,
  emptyLedger,
  authorizedIntegrity0160,
  integrity0160,
  parksTrialPolicy,
  recordedCi,
  recordedConsumer,
  sourcePullRequests,
  versionPrFiles,
} from "./evidence.ts";
import { compareLockfiles } from "./lockfile.ts";
import type { CandidateObservation, LockfileResult } from "./types.ts";

/** Forge's own generated-diff contract, pinned to the Forge commit that ran it. */
export const versionPrDiffDiagnostics = (validatorSha: string): string[] => {
  const policy: GeneratedReleaseDiffPolicy = {
    changesetPaths: changesets.map((entry) => entry.path),
    packages: [
      {
        changelogPath: "packages/parks/CHANGELOG.md",
        manifestPath: "packages/parks/package.json",
        name: "@outfitter/parks",
      },
    ],
    repository: parksTrialPolicy.repository,
  };
  const subject = {
    baseSha: commits.versionBase,
    headSha: commits.versionHead,
    repository: parksTrialPolicy.repository,
    runtime: `bun@${Bun.version}`,
    validatorSha,
    workflowSha: validatorSha,
  };
  return evaluateGeneratedReleaseDiff(subject, policy, {
    files: versionPrFiles,
    policyDigest: generatedReleaseDiffPolicyDigest(policy) ?? "invalid",
    state: "complete",
    subject,
  }).diagnostics;
};

/** The parks#154 candidate as Forge would have seen it before the merge. */
export const versionPrAtCut = (
  lockfile: LockfileResult,
  diffDiagnostics: string[]
): CandidateObservation => ({
  changesets,
  ci: recordedCi,
  consumer: recordedConsumer,
  diffDiagnostics,
  eventId: "parks-ci-49618677781",
  lockfile,
  mainTip: commits.versionBase,
  movedFiles: null,
  previousRelease: { sha: commits.release0160, version: "0.16.0" },
  sourcePullRequests,
  version: "0.17.0",
  versionPr: {
    author: "outfitter-dev[bot]",
    baseSha: commits.versionBase,
    headSha: commits.versionHead,
    labels: [],
    mergedSha: null,
    number: 154,
  },
});

export const mergedAt = (
  candidate: CandidateObservation,
  mainTip: string,
  movedFiles: string[] | null,
  eventId: string
): CandidateObservation => ({
  ...candidate,
  eventId,
  mainTip,
  movedFiles,
  versionPr: { ...candidate.versionPr, mergedSha: commits.merged0170 },
});

export interface RehearsalCase {
  name: string;
  result: TrialResult;
}

/** The four recorded cases. Reads no network and writes nothing. */
export const recordedCases = (
  lockfile: LockfileResult,
  validatorSha: string
): RehearsalCase[] => {
  const atCut = versionPrAtCut(
    lockfile,
    versionPrDiffDiagnostics(validatorSha)
  );
  const absent = { state: "absent" } as const;
  return [
    {
      name: "0.17.0 version PR when it was cut (head f4246b7)",
      result: evaluateCandidate(parksTrialPolicy, atCut, absent, emptyLedger()),
    },
    {
      name: "0.17.0 after merge, main at f5c14c1",
      result: evaluateCandidate(
        parksTrialPolicy,
        mergedAt(atCut, commits.merged0170, [], "parks-ci-49620278313"),
        absent,
        emptyLedger()
      ),
    },
    {
      name: "0.17.0 today, main moved to 5b73328",
      result: evaluateCandidate(
        parksTrialPolicy,
        mergedAt(
          atCut,
          commits.mainToday,
          [".github/workflows/release.yml", ".github/workflows/version-pr.yml"],
          "parks-ci-49626538784"
        ),
        absent,
        emptyLedger()
      ),
    },
    {
      name: "0.16.0 after its Forge-authorized publish (run 49551399680)",
      result: evaluateCandidate(
        parksTrialPolicy,
        {
          ...mergedAt(atCut, commits.release0160, [], "parks-npm-0.16.0"),
          version: "0.16.0",
          versionPr: {
            ...atCut.versionPr,
            headSha: commits.release0160,
            mergedSha: commits.release0160,
            number: 138,
          },
        },
        { integrity: integrity0160, state: "published" },
        {
          ...emptyLedger(),
          attempts: [
            {
              integrity: authorizedIntegrity0160,
              sourceSha: commits.release0160,
              status: "succeeded",
              version: "0.16.0",
            },
          ],
          pending: { "@outfitter/parks#latest": "@outfitter/parks@0.16.0" },
        }
      ),
    },
  ];
};

if (import.meta.main) {
  const [basePath, headPath, validatorSha] = process.argv.slice(2);
  if (
    basePath === undefined ||
    headPath === undefined ||
    validatorSha === undefined
  ) {
    console.error(
      "Usage: bun qualification/parks-release/rehearse.ts <base bun.lock> <head bun.lock> <forge sha>"
    );
    process.exit(2);
  }
  const lockfile = compareLockfiles({
    base: readFileSync(basePath, "utf-8"),
    fromVersion: "0.16.0",
    head: readFileSync(headPath, "utf-8"),
    toVersion: "0.17.0",
    workspace: "packages/parks",
  });
  console.log(
    JSON.stringify(
      { cases: recordedCases(lockfile, validatorSha), lockfile },
      null,
      2
    )
  );
}

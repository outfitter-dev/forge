import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  readBuildkiteAdvisoryTrial,
  runBuildkiteAdvisoryTrial,
  TRIAL_CONTEXT,
  TRIAL_REPOSITORY,
} from "../src/buildkite-advisory-trial.ts";
import type { BuildkiteStatusWrite } from "../src/buildkite-status-publication.ts";
import type { GateStatusDocument } from "../src/buildkite-status-refresh.ts";
import { evaluateEvidence } from "../src/evaluate-evidence.ts";
import type { GitHubPullRequest } from "../src/github-pull-request-types.ts";
import { passingFactsV2, policyV2 } from "./agent-review-fixtures.ts";
import { BASE, HEAD, REPOSITORY } from "./evidence-fixtures.ts";

const roots: string[] = [];
const uuid = "00000000-0000-4000-8000-000000000001";

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { force: true, recursive: true });
  }
});

const fixture = () => {
  const root = mkdtempSync(path.join(tmpdir(), "forge-trial-"));
  roots.push(root);
  return {
    collection: {
      admission: {
        base: BASE,
        buildId: uuid,
        head: HEAD,
        jobId: uuid,
        organizationId: uuid,
        pipelineId: uuid,
        pullRequest: 1,
        queueId: uuid,
        repository: TRIAL_REPOSITORY,
      },
      artifactOrigins: [],
      artifactPath: "receipt.json",
      buildNumber: 1,
      captureRoot: path.join(root, "capture"),
      expectation: null,
      organizationSlug: "outfitter",
      outputRoot: path.join(root, "output"),
      pipelineSlug: "forge",
    },
    operatorRoot: root,
    policy: path.join(root, "policy.json"),
    producerId: 10,
    runId: "trial",
    state: path.join(root, "state"),
  };
};

const pull: GitHubPullRequest = {
  author: { id: 10, login: "fixture", type: "User" },
  base: {
    ref: "main",
    repositoryId: 1,
    repositoryName: TRIAL_REPOSITORY,
    sha: BASE,
  },
  draft: false,
  head: { ref: "proposal", repositoryId: 1, sha: HEAD },
  labels: [],
  mergeable: true,
  merged: false,
  number: 1,
  requestedReviewers: [],
  requestedTeams: [],
  state: "open",
};

test("trial reserves one attempt, evaluates with the collected file, and confirms readback", async () => {
  const input = fixture();
  const statuses: BuildkiteStatusWrite[] = [];
  const evaluation = evaluateEvidence(passingFactsV2(), policyV2());
  if (evaluation.status !== "evaluated") {
    throw new Error("Invalid fixture");
  }
  // Bind the real reviewed fixture to the trial repository in both copies.
  expect(evaluation.input.facts.event).toBe("pull_request");
  if (evaluation.input.facts.event !== "pull_request") {
    throw new Error("Invalid event");
  }
  expect(evaluation.input.facts.pullRequest.subject.repository).toBe(
    REPOSITORY
  );
  evaluation.input.facts.pullRequest.subject.repository = TRIAL_REPOSITORY;
  const io = {
    collect: () => Promise.resolve("/protected/receipt.json"),
    evaluate: (receipt: string | null): Promise<GateStatusDocument> => {
      expect(receipt).toBe("/protected/receipt.json");
      return Promise.resolve({
        eligible: evaluation.eligible,
        evaluation,
        kind: "forge-gate",
        rejectedReceipts: [],
        runId: input.runId,
        schemaVersion: 2,
        status: "evaluated",
        subject: {
          baseSha: BASE,
          headSha: HEAD,
          pullRequest: 1,
          repository: TRIAL_REPOSITORY,
        },
      });
    },
    transport: {
      latest: () => Promise.resolve(statuses.at(-1) ?? null),
      pullRequests: () => Promise.resolve([pull]),
      write: (status: BuildkiteStatusWrite) => {
        statuses.push(status);
        return Promise.resolve();
      },
    },
  };
  expect(await runBuildkiteAdvisoryTrial(input, io)).toEqual({
    readback: "confirmed",
    runId: "trial",
    state: "success",
    status: "published",
  });
  expect(statuses.map((status) => [status.context, status.state])).toEqual([
    [TRIAL_CONTEXT, "pending"],
    [TRIAL_CONTEXT, "success"],
  ]);
  expect(await runBuildkiteAdvisoryTrial(input, io)).toMatchObject({
    reason: "trial-reservation-unavailable",
    status: "withheld",
  });
  expect(statuses).toHaveLength(2);

  const noReceipt = fixture();
  statuses.length = 0;
  expect(
    await runBuildkiteAdvisoryTrial(noReceipt, {
      ...io,
      collect: () => Promise.resolve(null),
      evaluate: (receipt) => {
        expect(receipt).toBeNull();
        return io.evaluate("/protected/receipt.json");
      },
    })
  ).toMatchObject({ reason: "gate-unavailable", status: "withheld" });
  expect(statuses.map(({ state }) => state)).toEqual(["pending"]);

  const noReadback = fixture();
  statuses.length = 0;
  expect(
    await runBuildkiteAdvisoryTrial(noReadback, {
      ...io,
      transport: { ...io.transport, latest: () => Promise.resolve(null) },
    })
  ).toMatchObject({ reason: "trial-readback-unconfirmed", status: "withheld" });
  expect(statuses.map(({ state }) => state)).toEqual(["pending", "success"]);
});

const unexpected = (): never => {
  throw new Error("unexpected evaluation");
};

test("trial refuses a moved admitted base before collecting or evaluating", async () => {
  const input = fixture();
  input.collection.admission.base = "c".repeat(40);
  const written: string[] = [];
  expect(
    await runBuildkiteAdvisoryTrial(input, {
      collect: unexpected,
      evaluate: unexpected,
      transport: {
        latest: () => Promise.resolve(null),
        pullRequests: () => Promise.resolve([pull]),
        write: (status) => {
          written.push(status.state);
          return Promise.resolve();
        },
      },
    })
  ).toMatchObject({ reason: "gate-unavailable", status: "withheld" });
  expect(written).toEqual(["pending"]);
});

test("trial only accepts a private operator file for Forge", async () => {
  const input = fixture();
  const file = path.join(input.operatorRoot, "trial.json");
  writeFileSync(file, JSON.stringify(input), { mode: 0o600 });
  await expect(readBuildkiteAdvisoryTrial(file)).resolves.toMatchObject(input);
  chmodSync(file, 0o644);
  await expect(readBuildkiteAdvisoryTrial(file)).resolves.toBeNull();
  chmodSync(file, 0o600);
  input.collection.admission.repository = "example/unrelated";
  writeFileSync(file, JSON.stringify(input));
  await expect(readBuildkiteAdvisoryTrial(file)).resolves.toBeNull();
});

import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { collectShadowChecks } from "../qualification/linux-shadow/collect.ts";
import type { ShadowCollection } from "../qualification/linux-shadow/collect.ts";
import { linuxShadowPipeline } from "../qualification/linux-shadow/pipeline.ts";
import {
  shadowProfile,
  SHADOW_PRODUCER,
  SHADOW_ROUTE,
} from "../qualification/linux-shadow/profile.ts";
import {
  SHADOW_CLUSTER,
  SHADOW_QUEUE,
} from "../qualification/linux-shadow/provider.ts";
import { digest } from "../src/check-config.ts";
import { freezeCheckPlan } from "../src/check-plan.ts";
import { parseReceipt } from "../src/check-result-receipt.ts";
import {
  checkResultsFixture,
  BASE,
  HEAD,
  RUNNER,
  uuid,
} from "./check-results-fixture.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { force: true, recursive: true });
  }
});

const collection = (): ShadowCollection => {
  const root = mkdtempSync(path.join(tmpdir(), "forge-shadow-collection-"));
  roots.push(root);
  const config = readFileSync(
    path.resolve(import.meta.dir, "../examples/checks/forge-linux-v2.json"),
    "utf-8"
  );
  const admission = freezeCheckPlan({
    profile: shadowProfile(RUNNER, "1.4.4", "fixture lockfile"),
    proposedConfig: config,
    subject: {
      base: BASE,
      head: HEAD,
      kind: "pull-request",
      repository: "outfitter-dev/forge",
    },
    trustedConfig: config,
  });
  const expected = linuxShadowPipeline(RUNNER);
  const seed = checkResultsFixture();
  const jobs: unknown[] = [];
  const artifacts: ShadowCollection["artifacts"] = [];
  for (const [index, step] of expected.steps.entries()) {
    const checkId = step.key.replace("shadow-", "");
    const check = admission.plan.checks.find((entry) => entry.id === checkId);
    const route = check?.routes[0];
    const prior = seed.observations.find((entry) => entry.checkId === checkId);
    if (
      route === undefined ||
      check === undefined ||
      prior?.receiptBytes === null ||
      prior?.receiptBytes === undefined ||
      prior.capture === null
    ) {
      throw new Error("Incomplete fixture");
    }
    const receiptValue = parseReceipt(prior.receiptBytes);
    if (receiptValue === null) {
      throw new TypeError("Expected a check receipt");
    }
    const receipt = structuredClone(receiptValue);
    const jobId = uuid(index + 10);
    receipt.configBefore = admission.plan.configDigest;
    receipt.configAfter = admission.plan.configDigest;
    receipt.route = { attemptId: jobId, id: SHADOW_ROUTE, jobId };
    const receiptBytes = `${JSON.stringify(receipt)}\n`;
    const capture = {
      ...prior.capture,
      attemptId: jobId,
      execution: { ...prior.capture.execution, id: jobId },
      isolationDigest: route.isolationDigest,
      jobId,
      planIdentity: admission.plan.identity,
      provenanceDigest: route.provenanceDigest,
      provenanceIdentity: SHADOW_PRODUCER,
      receiptSha256: digest(receiptBytes),
      requirementsDigest: check.requirementsDigest,
      routeId: SHADOW_ROUTE,
      toolchainProfileDigest: route.toolchainProfileDigest,
    };
    jobs.push({
      agent: { arch: "amd64", os_id: "ubuntu_24.04.5", queue: "linux-medium" },
      build_url:
        "https://api.buildkite.com/v2/organizations/outfitter/pipelines/forge-shadow/builds/1",
      cluster_id: SHADOW_CLUSTER,
      cluster_queue_id: SHADOW_QUEUE,
      command: step.command.replaceAll("$$", "$"),
      exit_status: 0,
      id: jobId,
      retried: false,
      soft_failed: false,
      state: "passed",
      step_key: step.key,
      type: "script",
    });
    for (const [offset, name, bytes] of [
      [0, "receipt", receiptBytes],
      [1, "capture", `${JSON.stringify(capture)}\n`],
    ] as const) {
      const file = path.join(root, `${checkId}-${name}.json`);
      writeFileSync(file, bytes);
      artifacts.push({
        file,
        metadata: {
          file_size: Buffer.byteLength(bytes),
          id: uuid(100 + index * 2 + offset),
          job_id: jobId,
          path: `${checkId}/${name}.json`,
          state: "finished",
        },
      });
    }
  }
  const build = {
    commit: HEAD,
    id: uuid(3),
    number: 1,
    pipeline_slug: "forge-shadow",
    source: "api",
  };
  return {
    admission,
    artifacts,
    buildAfter: structuredClone(build),
    buildBefore: structuredClone(build),
    jobsAfter: structuredClone(jobs),
    jobsBefore: jobs,
    pipeline: {
      cluster_id: SHADOW_CLUSTER,
      configuration: JSON.stringify(expected),
      id: uuid(2),
      provider: {
        settings: {
          build_branches: false,
          build_pull_request_forks: false,
          build_pull_requests: false,
          build_tags: false,
          github_workflow_access_tokens_enabled: false,
          publish_commit_status: false,
          publish_commit_status_per_step: false,
          trigger_mode: "none",
        },
      },
      repository: "https://github.com/outfitter-dev/forge.git",
      slug: "forge-shadow",
    },
  };
};

test("authenticates raw provider snapshots and exact job artifacts before aggregation", async () => {
  const input = collection();
  const first = await collectShadowChecks(input, RUNNER);
  const second = await collectShadowChecks(input, RUNNER);
  expect(first.verdict.conclusion).toBe("success");
  expect(first.verdict.checks.map((check) => check.state)).toEqual([
    "passed",
    "passed",
  ]);
  expect(first.executionId).not.toBe(second.executionId);
});

test("a green provider job without its protected capture remains nonpassing", async () => {
  const input = collection();
  input.artifacts = input.artifacts.filter(
    ({ metadata }) =>
      typeof metadata !== "object" ||
      metadata === null ||
      !("path" in metadata) ||
      metadata.path !== "test/capture.json"
  );
  const result = await collectShadowChecks(input, RUNNER);
  expect(result.verdict.conclusion).toBe("failure");
});

test("rejects stale source, changed command and retried API observations", () => {
  const stale = collection();
  if (typeof stale.buildAfter !== "object" || stale.buildAfter === null) {
    throw new Error("Missing fixture build");
  }
  Reflect.set(stale.buildAfter, "commit", "d".repeat(40));
  expect(collectShadowChecks(stale, RUNNER)).rejects.toThrow("build changed");
  const changed = collection();
  const [changedJob] = changed.jobsAfter;
  if (typeof changedJob !== "object" || changedJob === null) {
    throw new Error("Missing fixture job");
  }
  Reflect.set(changedJob, "command", "exit 0");
  expect(collectShadowChecks(changed, RUNNER)).rejects.toThrow(
    "admitted command"
  );
  const retry = collection();
  const [retriedJob] = retry.jobsAfter;
  if (typeof retriedJob !== "object" || retriedJob === null) {
    throw new Error("Missing fixture job");
  }
  Reflect.set(retriedJob, "retried", true);
  expect(collectShadowChecks(retry, RUNNER)).rejects.toThrow(
    "admitted command"
  );
});

test("refuses duplicate artifacts and an edited pipeline", () => {
  const duplicate = collection();
  const [artifact] = duplicate.artifacts;
  if (artifact === undefined) {
    throw new Error("Missing fixture artifact");
  }
  duplicate.artifacts.push(artifact);
  expect(collectShadowChecks(duplicate, RUNNER)).rejects.toThrow("ambiguous");
  const edited = collection();
  if (typeof edited.pipeline !== "object" || edited.pipeline === null) {
    throw new Error("Missing fixture pipeline");
  }
  Reflect.set(edited.pipeline, "configuration", JSON.stringify({ steps: [] }));
  expect(collectShadowChecks(edited, RUNNER)).rejects.toThrow(
    "approved settings"
  );
});

test("a malformed capture blocks only its check and keeps the other result", async () => {
  const input = collection();
  const capture = input.artifacts.find(
    ({ file }) => path.basename(file) === "test-capture.json"
  );
  if (capture === undefined) {
    throw new Error("Missing fixture capture");
  }
  // Preserve the authenticated byte count so validation reaches the decoded capture.
  writeFileSync(capture.file, "{}".padEnd(readFileSync(capture.file).length));
  const { verdict } = await collectShadowChecks(input, RUNNER);
  expect(verdict.conclusion).toBe("failure");
  expect(
    verdict.checks.find(({ checkId }) => checkId === "test")
  ).toMatchObject({
    reasons: ["capture-invalid"],
    state: "blocked",
  });
  expect(verdict.checks.find(({ checkId }) => checkId !== "test")?.state).toBe(
    "passed"
  );
});

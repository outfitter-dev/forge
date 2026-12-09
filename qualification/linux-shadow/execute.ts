import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { digest } from "../../src/check-config.ts";
import { freezeCheckPlan } from "../../src/check-plan.ts";
import type { CheckCapture } from "../../src/check-result-types.ts";
import { receiptExitCode, runCheck } from "../../src/run-check.ts";
import { readShadowInvocation, verifyShadowBunPin } from "./invocation.ts";
import { protectedTreeDigest } from "./isolation.ts";
import { SHADOW_CONFIG, SHADOW_ROUTE, shadowProfile } from "./profile.ts";

const required = (name: string): string => {
  const value = process.env[name];
  if (value === undefined || value === "") {
    throw new Error(`Missing trusted job input ${name}`);
  }
  return value;
};

const oid = (value: string): string => {
  if (!/^[a-f0-9]{40}$/u.test(value)) {
    throw new Error("Expected a full admitted commit SHA");
  }
  return value;
};

const readBase = (
  trustedRoot: string,
  launcher: string,
  base: string,
  file: string
): string => {
  const result = Bun.spawnSync(
    [
      launcher,
      "/usr/bin/git",
      "--no-replace-objects",
      "-c",
      `safe.directory=${trustedRoot}`,
      "-c",
      "core.fsmonitor=false",
      "show",
      `${base}:${file}`,
    ],
    {
      cwd: trustedRoot,
      env: {
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        PATH: "/usr/bin:/bin",
      },
    }
  );
  if (result.exitCode !== 0) {
    throw new Error("Trusted base bytes could not be read");
  }
  return result.stdout.toString();
};

const run = async (): Promise<number> => {
  const {
    checkId,
    trustedRoot,
    projectRoot,
    dependencyRoot,
    launcher,
    outputRoot,
    runnerRevision,
  } = readShadowInvocation();
  const head = oid(required("BUILDKITE_COMMIT"));
  const base = oid(required("FORGE_SHADOW_BASE"));
  const jobId = required("BUILDKITE_JOB_ID");
  const config = readBase(trustedRoot, launcher, base, SHADOW_CONFIG);
  const lockfile = readBase(trustedRoot, launcher, base, "bun.lock");
  const packageJson = readBase(trustedRoot, launcher, base, "package.json");
  const bun = readBase(trustedRoot, launcher, base, ".bun-version").trim();
  await verifyShadowBunPin(projectRoot, bun);
  if (
    lockfile !==
      (await readFile(path.join(projectRoot, "bun.lock"), "utf-8")) ||
    lockfile !==
      (await readFile(path.join(trustedRoot, "bun.lock"), "utf-8")) ||
    lockfile !==
      (await readFile(path.join(dependencyRoot, "bun.lock"), "utf-8")) ||
    packageJson !==
      (await readFile(path.join(trustedRoot, "package.json"), "utf-8")) ||
    packageJson !==
      (await readFile(path.join(projectRoot, "package.json"), "utf-8")) ||
    packageJson !==
      (await readFile(path.join(dependencyRoot, "package.json"), "utf-8"))
  ) {
    throw new Error("The subject changed the admitted toolchain or lockfile");
  }
  const admission = freezeCheckPlan({
    profile: shadowProfile(runnerRevision, bun, lockfile),
    proposedConfig: await readFile(
      path.join(projectRoot, SHADOW_CONFIG),
      "utf-8"
    ),
    subject: {
      base,
      head,
      kind: "pull-request",
      repository: "outfitter-dev/forge",
    },
    trustedConfig: config,
  });
  if (admission.status !== "ready") {
    throw new Error(`Shadow admission is ${admission.status}`);
  }
  const planned = admission.plan.checks.find((check) => check.id === checkId);
  const route = planned?.routes.find(
    (candidate) => candidate.id === SHADOW_ROUTE
  );
  if (route === undefined || planned === undefined) {
    throw new Error("The selected shadow check has no admitted route");
  }
  const output = path.join(outputRoot, checkId);
  await mkdir(output, { mode: 0o700, recursive: true });
  const protectedConfig = path.join(output, "forge.json");
  await writeFile(protectedConfig, config, { mode: 0o444 });
  const protectedRoots = [trustedRoot, projectRoot, dependencyRoot];
  const sourceDigest = protectedTreeDigest(projectRoot, protectedRoots);
  const trustedDigest = protectedTreeDigest(trustedRoot, protectedRoots);
  const dependencyDigest = protectedTreeDigest(dependencyRoot, protectedRoots);
  const startedAt = new Date().toISOString();
  const receipt = await runCheck(
    projectRoot,
    protectedConfig,
    base,
    {
      dependencyDirectory: path.join(dependencyRoot, "node_modules"),
      head,
      launcher,
      recordingRoot: path.join(output, "recording"),
      repository: admission.plan.repository,
      route: { attemptId: jobId, id: route.id, jobId },
      toolPath: "/opt/bun/bin:/usr/bin:/bin",
    },
    { checkId }
  );
  const bytes = `${JSON.stringify(receipt)}\n`;
  const exitCode = receiptExitCode(receipt);
  if (
    sourceDigest !== protectedTreeDigest(projectRoot, protectedRoots) ||
    trustedDigest !== protectedTreeDigest(trustedRoot, protectedRoots) ||
    dependencyDigest !== protectedTreeDigest(dependencyRoot, protectedRoots)
  ) {
    throw new Error(
      "Protected source or dependency contents changed during execution"
    );
  }
  const capture: CheckCapture = {
    attemptId: jobId,
    checkId,
    execution: {
      finishedAt: new Date().toISOString(),
      id: jobId,
      mode: "fresh",
      startedAt,
    },
    isolationDigest: route.isolationDigest,
    jobId,
    kind: "forge-check-capture",
    native: { arch: "x64", os: "linux" },
    planIdentity: admission.plan.identity,
    provenanceDigest: route.provenanceDigest,
    provenanceIdentity: route.provenanceIdentity,
    receiptSha256: digest(bytes),
    requirementsDigest: planned.requirementsDigest,
    routeId: SHADOW_ROUTE,
    runnerExitCode: exitCode,
    runnerRevision,
    runtime: {
      arch: process.arch,
      bun: Bun.version,
      platform: process.platform,
    },
    schemaVersion: 1,
    toolchainProfileDigest: route.toolchainProfileDigest,
  };
  await writeFile(path.join(output, "receipt.json"), bytes, { mode: 0o600 });
  await writeFile(
    path.join(output, "capture.json"),
    `${JSON.stringify(capture)}\n`,
    { mode: 0o600 }
  );
  await writeFile(
    path.join(output, "admission.json"),
    `${JSON.stringify(admission)}\n`,
    { mode: 0o600 }
  );
  await writeFile(
    path.join(output, "isolation.json"),
    `${JSON.stringify({ dependencyDigest, lockfileDigest: digest(lockfile), native: capture.native, runtime: capture.runtime, sourceDigest })}\n`,
    { mode: 0o600 }
  );
  return exitCode;
};

process.exitCode = await run();

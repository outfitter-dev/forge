import { expect, test } from "bun:test";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import { digest } from "../src/check-config.ts";
import { planDigest } from "../src/check-plan-profile.ts";
import { aggregateCheckResults } from "../src/check-results.ts";
import type { CheckReceipt } from "../src/check-types.ts";
import {
  normalizeCheckReceipts,
  normalizeTieredCheckReceipts,
} from "../src/normalize-check-receipts.ts";
import { runCheck, receiptExitCode } from "../src/run-check.ts";
import { policyV2 } from "./agent-review-fixtures.ts";
import { fixture, gitFixture, receipt } from "./check-fixtures.ts";
import {
  changeReceipt,
  checkResultsFixture,
  uuid,
} from "./check-results-fixture.ts";

test("historical route-less receipts retain the explicit legacy normalization rule", () => {
  const historical = receipt();
  expect(historical).not.toHaveProperty("route");
  const normalized = normalizeCheckReceipts([historical], {
    checks: { build: "check", lint: "check", test: "check" },
    provenance: policyV2().verification,
    pullRequest: 1,
  });
  expect(normalized.rejected).toEqual([]);
  expect(normalized.checks.every((check) => check.state === "passed")).toBe(
    true
  );
});

test("new admission evidence rejects historical route-less receipts", () => {
  const input = checkResultsFixture();
  for (const observation of input.observations) {
    changeReceipt(observation, (value) => {
      delete value.route;
    });
  }
  const result = aggregateCheckResults(input);
  expect(result.conclusion).toBe("failure");
  expect(
    result.checks.every((check) =>
      check.reasons.includes("receipt-route-missing")
    )
  ).toBe(true);
});

test.each([
  { attemptId: uuid(40), id: "linux-hosted", jobId: uuid(41) },
  { attemptId: uuid(99), id: "unissued", jobId: uuid(99) },
  null,
  "invalid",
])(
  "legacy normalizers cannot discard supplied issuance metadata %j",
  (route) => {
    const value = { ...receipt(), route };
    const result = normalizeCheckReceipts([value], {
      checks: { build: "check", lint: "check", test: "check" },
      provenance: policyV2().verification,
      pullRequest: 1,
    });
    const tiered = normalizeTieredCheckReceipts([value], {
      checks: [],
      provenance: policyV2().verification,
      pullRequest: 1,
    });
    expect(result).toEqual({
      checks: [],
      rejected: [{ code: "route-unverified", index: 0 }],
    });
    expect(tiered).toEqual({
      checks: [],
      rejected: [{ code: "route-unverified", index: 0 }],
    });
  }
);

test.each(["id", "jobId", "attemptId"] as const)(
  "receipt route %s must match trusted issuance",
  (field) => {
    const input = checkResultsFixture();
    const [observation] = input.observations;
    if (observation === undefined) {
      throw new Error("Missing fixture");
    }
    changeReceipt(observation, (value) => {
      value.route = {
        attemptId: observation.attemptId,
        id: "linux-hosted",
        jobId: observation.job?.jobId ?? uuid(10),
      };
      value.route[field] = "unissued";
    });
    const result = aggregateCheckResults(input);
    expect(result.conclusion).toBe("failure");
    expect(result.checks[0]?.reasons).toEqual(["receipt-route-mismatch"]);
  }
);

test.each([false, true])(
  "a %s failed result is judged identically across issued routes",
  (failed) => {
    const results = ["linux-hosted", "linux-home"].map((routeId) => {
      const input = checkResultsFixture();
      for (const check of input.admission.plan.checks) {
        const [route] = check.routes;
        if (route === undefined) {
          throw new Error("Missing fixture route");
        }
        Object.assign(route, { id: routeId });
      }
      const { identity: _, ...body } = input.admission.plan;
      Object.assign(input.admission.plan, { identity: planDigest(body) });
      for (const attempt of input.attempts) {
        attempt.planIdentity = input.admission.plan.identity;
        attempt.routeId = routeId;
      }
      for (const observation of input.observations) {
        if (!observation.capture || !observation.job) {
          throw new Error("Missing fixture capture");
        }
        observation.capture.planIdentity = input.admission.plan.identity;
        observation.capture.routeId = routeId;
        const value = JSON.parse(
          new TextDecoder().decode(observation.receiptBytes ?? undefined)
        ) as CheckReceipt;
        value.route = {
          attemptId: observation.attemptId,
          id: routeId,
          jobId: observation.job.jobId,
        };
        if (failed) {
          value.outcome = "failed";
          value.exitCode = 1;
          observation.capture.runnerExitCode = 1;
        }
        observation.receiptBytes = new TextEncoder().encode(
          JSON.stringify(value)
        );
        observation.capture.receiptSha256 = digest(observation.receiptBytes);
      }
      const result = aggregateCheckResults(input);
      expect(result.conclusion).toBe(failed ? "failure" : "success");
      return [
        result.conclusion,
        result.checks.map((check) => [check.state, check.reasons]),
      ];
    });
    expect(results[0]).toEqual(results[1]);
  }
);

test("the trusted runner issues the route while project stdout cannot replace it", async () => {
  const root = fixture(
    'console.log(JSON.stringify({route: {id:"project-selected"}}))'
  );
  try {
    const head = gitFixture(root, "rev-parse", "HEAD");
    const route = { attemptId: uuid(40), id: "linux-hosted", jobId: uuid(41) };
    const result = runCheck(root, path.join(root, "forge.json"), head, {
      head,
      repository: "example/project",
      route,
      toolPath: process.env.PATH ?? "/usr/bin:/bin",
    });
    const actual = await result;
    route.id = "mutated-after-issuance";
    expect(receiptExitCode(actual)).toBe(0);
    expect(actual.route).toEqual({
      attemptId: uuid(40),
      id: "linux-hosted",
      jobId: uuid(41),
    });
    expect(actual.route).not.toBe(route);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test("invalid trusted route issuance prevents project execution", async () => {
  const root = fixture('await Bun.write(".git/project-ran", "yes")');
  try {
    const head = gitFixture(root, "rev-parse", "HEAD");
    const actual = await runCheck(root, path.join(root, "forge.json"), head, {
      head,
      repository: "example/project",
      route: { attemptId: uuid(40), id: "", jobId: uuid(41) },
      toolPath: process.env.PATH ?? "/usr/bin:/bin",
    });
    expect(receiptExitCode(actual)).toBe(2);
    expect(actual.diagnostic).toBe("route-admission-invalid");
    expect(existsSync(path.join(root, ".git/project-ran"))).toBe(false);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test("valid route issuance preserves configuration failure diagnostics", async () => {
  const root = fixture();
  try {
    writeFileSync(path.join(root, "forge.json"), "not-json");
    gitFixture(root, "add", "forge.json");
    gitFixture(root, "commit", "-qm", "invalid config");
    const head = gitFixture(root, "rev-parse", "HEAD");
    const actual = await runCheck(root, path.join(root, "forge.json"), head, {
      head,
      repository: "example/project",
      route: { attemptId: uuid(40), id: "linux-hosted", jobId: uuid(41) },
      toolPath: process.env.PATH ?? "/usr/bin:/bin",
    });
    expect(receiptExitCode(actual)).toBe(2);
    expect(actual.diagnostic).toBe("config-invalid");
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

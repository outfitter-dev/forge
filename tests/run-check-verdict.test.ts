import { expect, test } from "bun:test";

import { runCheckVerdict } from "../src/run-check-verdict.ts";
import { checkResultsFixture, RUNNER } from "./check-results-fixture.ts";

test("publication retry reruns evaluation with fresh execution identity and actual runtime", () => {
  const input = checkResultsFixture();
  const first = runCheckVerdict(input, RUNNER);
  const retry = runCheckVerdict(input, RUNNER);
  expect(retry.executionId).not.toBe(first.executionId);
  expect(retry.verdict).toEqual(first.verdict);
  expect(retry.runtime).toEqual({
    arch: process.arch,
    bun: Bun.version,
    platform: process.platform,
  });
  expect(Date.parse(retry.finishedAt)).toBeGreaterThanOrEqual(
    Date.parse(retry.startedAt)
  );
  expect(retry.runnerRevision).toBe(RUNNER);
});

test("an invalid trusted executor revision cannot label an evaluation", () => {
  expect(() => runCheckVerdict(checkResultsFixture(), "main")).toThrow(
    "Invalid trusted verdict runner revision"
  );
});

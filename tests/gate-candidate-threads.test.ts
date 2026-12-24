import { expect, test } from "bun:test";

import { isRecord } from "../src/github-response.ts";
import {
  candidateJob,
  CANDIDATE,
  coordinatorFixture,
} from "./gate-coordinator-fixture.ts";

const resolved = (count: number) => Array.from({ length: count }, () => true);
const candidateWrites = (posted: Record<string, unknown>[]) =>
  posted.filter((check) => check.head_sha === CANDIDATE);

test.each([100, 101, 250])(
  "a queued pull request with %i resolved review threads can pass",
  async (count) => {
    const fx = await coordinatorFixture();
    fx.control.threads = resolved(count);
    await fx.deliver(candidateJob());
    expect(candidateWrites(fx.posted).at(-1)).toMatchObject({
      conclusion: "success",
    });
  }
);

test("an unresolved thread beyond the first page blocks the queued pull request", async () => {
  const fx = await coordinatorFixture();
  fx.control.threads = [...resolved(180), false];
  await fx.deliver(candidateJob());
  expect(candidateWrites(fx.posted)).toHaveLength(1);
  expect(candidateWrites(fx.posted)[0]).toMatchObject({
    conclusion: "failure",
    output: {
      title: "Blocked: the pull request has unresolved review findings",
    },
  });
});

test("a later thread that becomes unresolved replaces the candidate's pass", async () => {
  const fx = await coordinatorFixture();
  fx.control.threads = resolved(150);
  await fx.deliver(candidateJob());
  expect(candidateWrites(fx.posted).at(-1)).toMatchObject({
    conclusion: "success",
  });
  fx.control.threads = [...resolved(149), false];
  await fx.send("pull_request_review_thread", {
    action: "unresolved",
    pull_request: { head: { sha: "a".repeat(40) }, number: 12 },
  });
  await Promise.all(fx.waiting);
  expect(candidateWrites(fx.posted).at(-1)).toMatchObject({
    conclusion: "failure",
  });
});

test("threads that cannot be read to the end fail the candidate closed", async () => {
  const unavailable = await coordinatorFixture();
  unavailable.control.threads = resolved(101);
  unavailable.control.reviewReadable = false;
  await unavailable.deliver(candidateJob());
  const tooMany = await coordinatorFixture();
  tooMany.control.threads = resolved(1001);
  await tooMany.deliver(candidateJob());
  for (const fx of [unavailable, tooMany]) {
    expect(candidateWrites(fx.posted).length).toBeGreaterThan(0);
    const last = candidateWrites(fx.posted).at(-1);
    expect(last).toMatchObject({ conclusion: "failure" });
    const output = isRecord(last?.output) ? last.output : {};
    expect(String(output.summary)).toContain(
      "Failed candidate checks: threads."
    );
    expect(String(output.title)).toContain(
      "Blocked: the live merge candidate could not be qualified"
    );
    expect(
      candidateWrites(fx.posted).some((check) => check.conclusion === "success")
    ).toBe(false);
  }
});

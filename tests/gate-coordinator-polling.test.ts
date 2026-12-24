import { expect, test } from "bun:test";

import {
  candidateJob,
  CANDIDATE,
  coordinatorFixture,
  HEAD,
} from "./gate-coordinator-fixture.ts";

const TICKS = 24;
const tick = async (fx: Awaited<ReturnType<typeof coordinatorFixture>>) => {
  for (let index = 0; index < TICKS; index += 1) {
    // oxlint-disable-next-line no-await-in-loop -- Alarms fire one after another.
    await fx.coordinator().drain();
  }
};
const writesFor = (posted: Record<string, unknown>[], sha: string) =>
  posted.filter((check) => check.head_sha === sha);

test("a running build gets one waiting check and no five-second retry", async () => {
  const fx = await coordinatorFixture();
  fx.control.queuePresent = false;
  fx.control.sourceState = "pending";
  await fx.deliver({
    options: { refreshHead: true },
    sha: HEAD,
    source: "github:status.pending",
  });
  await tick(fx);
  expect(fx.posted).toHaveLength(1);
  expect(fx.posted[0]).toMatchObject({
    head_sha: HEAD,
    output: { title: "Waiting: the checks are still running" },
    status: "in_progress",
  });
  // Only the slow read is kept, so the alarms before it is due read nothing.
  expect(Object.keys(fx.store.read()?.work ?? {})).toEqual([HEAD]);
  expect(fx.alarmAt()).toBe(fx.clock.now + 60_000);
  expect(fx.statusReads).toHaveLength(2);

  fx.control.sourceState = "success";
  await fx.deliver({
    options: { awaitFinal: true, refreshHead: true },
    sha: HEAD,
    source: "github:status.success",
  });
  expect(fx.posted).toHaveLength(2);
  expect(fx.posted[1]).toMatchObject({ conclusion: "success" });
  expect(fx.store.read()?.work).toEqual({});
  expect(fx.alarmAt()).toBeNull();
});

test("a candidate waiting on its pull request's build is re-read without a new check each time", async () => {
  const fx = await coordinatorFixture();
  fx.control.sourceState = "pending";
  await fx.deliver(candidateJob());
  await tick(fx);
  expect(writesFor(fx.posted, CANDIDATE)).toHaveLength(1);
  expect(writesFor(fx.posted, CANDIDATE)[0]).toMatchObject({
    output: {
      title: "Waiting: the pull request's checks are still running",
    },
    status: "in_progress",
  });
  // The candidate stays under watch, so a change is still published.
  expect(fx.store.read()?.candidates[CANDIDATE]?.dirty).toBe(true);
  expect(fx.alarmAt()).not.toBeNull();
  fx.control.sourceState = "failure";
  await fx.coordinator().drain();
  expect(writesFor(fx.posted, CANDIDATE).at(-1)).toMatchObject({
    conclusion: "failure",
  });
});

test("a waiting verdict is published again after a revocation replaced it", async () => {
  const fx = await coordinatorFixture();
  await fx.deliver(candidateJob());
  expect(writesFor(fx.posted, CANDIDATE).at(-1)).toMatchObject({
    conclusion: "success",
  });
  fx.control.sourceState = "pending";
  await fx.deliver({
    options: { refreshHead: true },
    sha: HEAD,
    source: "github:status.pending",
  });
  const written = writesFor(fx.posted, CANDIDATE);
  expect(written).toHaveLength(3);
  expect(written[1]).toMatchObject({
    output: { title: "Waiting: the merge candidate awaits a fresh evaluation" },
  });
  expect(written[2]).toMatchObject({
    output: { title: "Waiting: the pull request's checks are still running" },
  });
  await tick(fx);
  expect(writesFor(fx.posted, CANDIDATE)).toHaveLength(3);
});

test("a delivered commit is evaluated by its own delivery ahead of retained retries", async () => {
  const fx = await coordinatorFixture();
  fx.control.queuePresent = false;
  await fx.deliver({ options: {}, sha: HEAD, source: "fixture:ordinary" });
  expect(writesFor(fx.posted, HEAD).at(-1)).toMatchObject({
    conclusion: "success",
  });
  for (let index = 1; index <= 6; index += 1) {
    const sha = index.toString(16).padStart(40, "0");
    fx.control.failingShas.add(sha);
    // oxlint-disable-next-line no-await-in-loop -- Deliveries arrive one after another.
    await fx.coordinator().receive({
      options: {},
      sha,
      source: "fixture:unavailable",
    });
  }
  fx.control.held = true;
  const response = await fx.send("pull_request", {
    action: "labeled",
    pull_request: { head: { sha: HEAD }, number: 12 },
  });
  expect(response.status).toBe(202);
  await Promise.all(fx.waiting);
  expect(writesFor(fx.posted, HEAD).at(-1)).toMatchObject({
    conclusion: "failure",
    output: { title: "Blocked: the pull request is on hold" },
  });
  expect(Object.keys(fx.store.read()?.work ?? {})).toHaveLength(6);
});

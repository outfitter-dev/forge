import { expect, test } from "bun:test";

import { BACKSTOP_READS } from "../src/gate-service/coordinator-backstop.ts";
import { MAX_PENDING_COMMITS } from "../src/gate-service/coordinator.ts";
import { verdictFor } from "../src/gate-service/verdict.ts";
import {
  CANDIDATE,
  coordinatorFixture,
  HEAD,
} from "./gate-coordinator-fixture.ts";

type Fixture = Awaited<ReturnType<typeof coordinatorFixture>>;
const MINUTE = 60_000;
const OTHER = "d".repeat(40);
const waitingFixture = async (): Promise<Fixture> => {
  const fx = await coordinatorFixture();
  fx.control.queuePresent = false;
  fx.control.sourceState = "pending";
  await fx.deliver({
    options: { awaitFinal: true, refreshHead: true },
    sha: HEAD,
    source: "github:status.pending",
  });
  return fx;
};
/** Runs the steps one after another, as alarms and deliveries arrive. */
const inTurn = async (
  times: number,
  step: (index: number) => Promise<unknown>
): Promise<void> => {
  for (let index = 0; index < times; index += 1) {
    // oxlint-disable-next-line no-await-in-loop -- Each step sees the state the one before it left.
    await step(index);
  }
};
/** Moves the clock to the armed alarm and runs it, as the object does. */
const fireAlarm = async (fx: Fixture): Promise<number> => {
  const at = fx.alarmAt();
  if (at === null) {
    throw new Error("No alarm is armed");
  }
  const waited = at - fx.clock.now;
  fx.clock.now = at;
  await fx.coordinator().drain();
  return waited;
};

test("a finished build is reported after a minute when its status event never arrives", async () => {
  const fx = await waitingFixture();
  expect(fx.posted).toHaveLength(1);
  expect(fx.posted[0]).toMatchObject({ status: "in_progress" });
  expect(fx.alarmAt()).toBe(fx.clock.now + MINUTE);

  // An early wake-up reads nothing and leaves the alarm where it was.
  const reads = fx.statusReads.length;
  fx.clock.now += 30_000;
  await fx.coordinator().drain();
  expect(fx.statusReads).toHaveLength(reads);
  expect(fx.alarmAt()).toBe(fx.clock.now + 30_000);

  fx.control.sourceState = "success";
  await fireAlarm(fx);
  expect(fx.posted).toHaveLength(2);
  expect(fx.posted[1]).toMatchObject({
    conclusion: "success",
    head_sha: HEAD,
  });
  expect(fx.store.read()?.work).toEqual({});
  expect(fx.alarmAt()).toBeNull();
});

test("a build that keeps running is read again at a growing interval without a new check", async () => {
  const fx = await waitingFixture();
  const sleeps = fx.sleeps.length;
  const waits: number[] = [];
  await inTurn(7, async () => {
    const reads = fx.statusReads.length;
    waits.push(await fireAlarm(fx));
    // One read to decide and one to confirm, with no wait for a lagging API.
    expect(fx.statusReads.length - reads).toBe(2);
  });
  expect(waits.map((wait) => wait / MINUTE)).toEqual([1, 2, 4, 8, 15, 15, 15]);
  expect(fx.sleeps).toHaveLength(sleeps);
  expect(fx.posted).toHaveLength(1);
  expect(fx.logs.at(-1)).toMatchObject({
    event: "gate.evaluated",
    source: "coordinator:backstop",
  });

  fx.control.sourceState = "failure";
  await fireAlarm(fx);
  expect(fx.posted).toHaveLength(2);
  expect(fx.posted[1]).toMatchObject({ conclusion: "failure" });
  expect(fx.alarmAt()).toBeNull();
});

test("the slow read of a running build ends after a fixed number of reads", async () => {
  const fx = await waitingFixture();
  await inTurn(BACKSTOP_READS - 1, () => fireAlarm(fx));
  expect(fx.alarmAt()).not.toBeNull();
  await fireAlarm(fx);
  expect(fx.alarmAt()).toBeNull();
  expect(fx.store.read()?.work).toEqual({});
  expect(fx.posted).toHaveLength(1);
  // The waiting check still blocks, and an event still decides the commit.
  fx.control.sourceState = "success";
  await fx.deliver({
    options: { awaitFinal: true, refreshHead: true },
    sha: HEAD,
    source: "github:status.success",
  });
  expect(fx.posted.at(-1)).toMatchObject({ conclusion: "success" });
});

test("a slow read that fails keeps its slow pace and a waiting check stays", async () => {
  const fx = await waitingFixture();
  fx.control.failingShas.add(HEAD);
  expect(await fireAlarm(fx)).toBe(MINUTE);
  expect(fx.alarmAt()).toBe(fx.clock.now + 2 * MINUTE);
  expect(fx.posted).toHaveLength(1);
  fx.control.failingShas.delete(HEAD);
  fx.control.sourceState = "success";
  await fireAlarm(fx);
  expect(fx.posted.at(-1)).toMatchObject({ conclusion: "success" });
});

test("a pull request that closes while its build runs ends the slow read", async () => {
  const fx = await waitingFixture();
  fx.control.closed = true;
  await fireAlarm(fx);
  expect(fx.posted).toHaveLength(1);
  expect(fx.store.read()?.work).toEqual({});
  expect(fx.alarmAt()).toBeNull();
});

test("a retry that is due is not postponed by deliveries or by a slow read", async () => {
  const fx = await waitingFixture();
  const started = fx.clock.now;
  fx.control.failingShas.add(OTHER);
  await fx.coordinator().receive({
    options: {},
    sha: OTHER,
    source: "fixture:unavailable",
  });
  await fx.coordinator().drain(OTHER);
  expect(fx.alarmAt()).toBe(started + 5000);
  await inTurn(4, async () => {
    fx.clock.now += 1000;
    await fx.send("pull_request", {
      action: "labeled",
      pull_request: { head: { sha: HEAD }, number: 12 },
    });
    await Promise.all(fx.waiting);
  });
  expect(fx.alarmAt()).toBe(started + 5000);
  // The alarm takes the retry, and the running build keeps its own time.
  const reads = fx.statusReads.filter((sha) => sha === HEAD).length;
  fx.control.failingShas.delete(OTHER);
  fx.control.states.set(OTHER, "success");
  await fireAlarm(fx);
  expect(fx.posted.at(-1)).toMatchObject({
    conclusion: "success",
    head_sha: OTHER,
  });
  expect(fx.statusReads.filter((sha) => sha === HEAD)).toHaveLength(reads);
  expect(Object.keys(fx.store.read()?.work ?? {})).toEqual([HEAD]);
});

test("running builds give up their place when the coordinator is full", async () => {
  const fx = await waitingFixture();
  const shas = Array.from({ length: MAX_PENDING_COMMITS }, (_, index) =>
    (index + 1).toString(16).padStart(40, "0")
  );
  await inTurn(shas.length - 1, async (index) => {
    const sha = shas[index + 1] ?? "";
    fx.control.failingShas.add(sha);
    await fx.coordinator().receive({
      options: {},
      sha,
      source: "fixture:unavailable",
    });
  });
  expect(Object.keys(fx.store.read()?.work ?? {})).toHaveLength(
    MAX_PENDING_COMMITS
  );
  const [first] = shas;
  await fx.coordinator().receive({
    options: {},
    sha: first ?? "",
    source: "fixture:ordinary",
  });
  const work = Object.keys(fx.store.read()?.work ?? {});
  expect(work).toHaveLength(MAX_PENDING_COMMITS);
  expect(work).not.toContain(HEAD);
  expect(
    fx.coordinator().receive({
      options: {},
      sha: "e".repeat(40),
      source: "fixture:ordinary",
    })
  ).rejects.toThrow("Forge coordinator is full");
});

test("a check asked for again during a review outage is written once more, not on every retry", async () => {
  const fx = await coordinatorFixture();
  fx.control.queuePresent = false;
  fx.control.reviewReadable = false;
  await fx.deliver({ options: {}, sha: HEAD, source: "fixture:ordinary" });
  expect(fx.posted).toHaveLength(1);
  await fx.coordinator().receive({
    options: {},
    sha: HEAD,
    source: "github:check_run.rerequested",
  });
  await fx.coordinator().drain(HEAD);
  expect(fx.posted).toHaveLength(2);
  await inTurn(5, () => fx.coordinator().drain());
  expect(fx.posted).toHaveLength(2);
  expect(fx.store.read()?.work[HEAD]?.pending).toBe(true);
});

test("a Re-evaluate rewrite still happens when an alarm or a later event takes the work", async () => {
  const alarmed = await coordinatorFixture();
  alarmed.control.queuePresent = false;
  alarmed.control.reviewReadable = false;
  await alarmed.deliver({ options: {}, sha: HEAD, source: "fixture:ordinary" });
  await alarmed.coordinator().receive({
    options: {},
    sha: HEAD,
    source: "github:check_run.rerequested",
  });
  await alarmed.coordinator().drain();
  expect(alarmed.posted).toHaveLength(2);

  const overwritten = await coordinatorFixture();
  overwritten.control.queuePresent = false;
  overwritten.control.reviewReadable = false;
  await overwritten.deliver({
    options: {},
    sha: HEAD,
    source: "fixture:ordinary",
  });
  await overwritten.coordinator().receive({
    options: {},
    sha: HEAD,
    source: "github:check_run.rerequested",
  });
  await overwritten.coordinator().receive({
    options: { refreshHead: true },
    sha: HEAD,
    source: "github:status.success",
  });
  await overwritten.coordinator().drain(HEAD);
  expect(overwritten.posted).toHaveLength(2);
});

test("a finished build is reported at its minute while another commit keeps being retried", async () => {
  const fx = await waitingFixture();
  const started = fx.clock.now;
  fx.control.failingShas.add(OTHER);
  await fx.coordinator().receive({
    options: {},
    sha: OTHER,
    source: "fixture:unavailable",
  });
  await fx.coordinator().drain(OTHER);
  // The build finishes and its status event never arrives.
  fx.control.states.set(HEAD, "success");
  const alarms: number[] = [];
  await inTurn(16, async () => {
    await fireAlarm(fx);
    alarms.push(fx.clock.now - started);
  });
  expect(fx.posted.at(-1)).toMatchObject({
    conclusion: "success",
    head_sha: HEAD,
  });
  // The retry keeps its five seconds; the slow read adds one alarm of its own.
  expect(alarms).toEqual([
    5000, 10_000, 15_000, 20_000, 25_000, 30_000, 35_000, 40_000, 45_000,
    50_000, 55_000, 60_000, 60_000, 65_000, 70_000, 75_000,
  ]);
  expect(Object.keys(fx.store.read()?.work ?? {})).toEqual([OTHER]);
});

test("a run that fails before it reads leaves a due slow read to the next retry", async () => {
  const fx = await waitingFixture();
  const read = fx.deps.fetch;
  fx.deps.fetch = (input, init) =>
    input.endsWith("/access_tokens")
      ? Promise.resolve(new Response("unavailable", { status: 503 }))
      : read(input, init);
  // A passed candidate that must be revoked makes the run need a token first.
  const state = fx.store.read();
  if (state === undefined) {
    throw new Error("The fixture holds no state");
  }
  state.candidates[CANDIDATE] = {
    decision: {
      candidate: true,
      status: {
        context: "buildkite/forge-check",
        createdAt: "2026-12-07T19:59:55Z",
        creatorId: 157_537_426,
        creatorLogin: "buildkite[bot]",
        description: null,
        state: "success",
        targetUrl: null,
      },
      verdict: verdictFor([]),
    },
    dirty: true,
    generation: state.generation,
    invalidated: false,
    retired: false,
  };
  await fx.store.save(state, fx.alarmAt());
  fx.clock.now += MINUTE;
  await fx.coordinator().drain();
  expect(fx.alarmAt()).toBe(fx.clock.now + 5000);
  expect(fx.store.read()?.work[HEAD]?.backstop).toMatchObject({ reads: 0 });
  await fireAlarm(fx);
  expect(fx.alarmAt()).toBe(fx.clock.now + 5000);
});

test("the last slow read keeps a five-second retry when review state is unavailable", async () => {
  const fx = await waitingFixture();
  await inTurn(BACKSTOP_READS - 1, () => fireAlarm(fx));
  fx.control.sourceState = "success";
  fx.control.reviewReadable = false;
  await fireAlarm(fx);
  expect(fx.posted.at(-1)).toMatchObject({
    output: {
      title: "Waiting: the pull request's review state could not be read",
    },
    status: "in_progress",
  });
  expect(fx.store.read()?.work[HEAD]?.pending).toBe(true);
  expect(fx.alarmAt()).toBe(fx.clock.now + 5000);
});

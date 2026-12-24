import { expect, test } from "bun:test";

import { MAX_PENDING_COMMITS } from "../src/gate-service/coordinator.ts";
import {
  candidateJob,
  CANDIDATE,
  coordinatorFixture,
  HEAD,
  holdJob,
  REPOSITORY,
} from "./gate-coordinator-fixture.ts";

const candidateWrites = (posted: Record<string, unknown>[]) =>
  posted.filter((check) => check.head_sha === CANDIDATE);

test("an unrelated refresh with unreadable queue classification revokes a stored candidate pass", async () => {
  const fx = await coordinatorFixture();
  await fx.deliver(candidateJob());
  fx.control.queueAvailable = false;
  await fx.deliver({
    options: {},
    sha: "d".repeat(40),
    source: "fixture:unrelated",
  });
  expect(candidateWrites(fx.posted).at(-1)).toMatchObject({
    status: "in_progress",
  });
  expect(fx.store.read()?.candidates[CANDIDATE]?.dirty).toBe(true);
  expect(fx.alarmAt()).not.toBeNull();
});

test("the candidate binding is durable before its first green publication", async () => {
  const fx = await coordinatorFixture();
  await fx.deliver(candidateJob());
  expect(fx.mappingBeforeGreen).toEqual([true]);
  expect(fx.store.read()?.candidates[CANDIDATE]).toMatchObject({
    decision: { candidatePullHead: HEAD, candidatePullNumber: 12 },
    dirty: false,
  });
  expect(fx.alarmAt()).toBeNull();
});

test("production handler dispatches verified work to the repository/main coordinator", async () => {
  const fx = await coordinatorFixture();
  const response = await fx.send("status", {
    context: "buildkite/forge-check",
    sha: CANDIDATE,
    state: "success",
  });
  expect(response.status).toBe(202);
  await Promise.all(fx.waiting);
  expect(fx.routed).toEqual([`${REPOSITORY}:main`]);
  expect(candidateWrites(fx.posted).at(-1)).toMatchObject({
    conclusion: "success",
  });
});

test("restart, late hold, queue outage and an older in-flight success retain a revocation until recovery", async () => {
  const fx = await coordinatorFixture();
  await fx.deliver(candidateJob());
  const restarted = fx.restart();
  await restarted.recover();
  const entered = Promise.withResolvers<undefined>();
  const release = Promise.withResolvers<undefined>();
  fx.control.beforeWrite = async (body) => {
    if (body.head_sha === CANDIDATE && body.conclusion === "success") {
      fx.control.beforeWrite = undefined;
      entered.resolve(undefined);
      await release.promise;
    }
  };
  await restarted.receive(candidateJob());
  const older = restarted.drain();
  await entered.promise;
  fx.control.held = true;
  fx.control.queueAvailable = false;
  fx.control.writesAvailable = false;
  const response = await fx.send("pull_request", {
    action: "labeled",
    pull_request: { head: { sha: HEAD }, number: 12 },
  });
  expect(response.status).toBe(202);
  release.resolve(undefined);
  await older;
  await Promise.all(fx.waiting);
  expect(fx.store.read()?.candidates[CANDIDATE]?.dirty).toBe(true);
  expect(fx.alarmAt()).not.toBeNull();

  const afterFailure = fx.restart();
  fx.control.writesAvailable = true;
  await afterFailure.recover();
  await afterFailure.drain();
  expect(candidateWrites(fx.posted).at(-1)).toMatchObject({
    status: "in_progress",
  });
  expect(candidateWrites(fx.posted).at(-1)).not.toHaveProperty("conclusion");
  expect(fx.store.read()?.candidates[CANDIDATE]?.dirty).toBe(true);
  expect(fx.alarmAt()).not.toBeNull();
  const revocationIndex = fx.posted.length;

  fx.control.queueAvailable = true;
  await afterFailure.drain();
  await afterFailure.drain();
  expect(candidateWrites(fx.posted).at(-1)).toMatchObject({
    conclusion: "failure",
  });
  expect(
    fx.posted
      .slice(revocationIndex)
      .some(
        (check) =>
          check.head_sha === CANDIDATE && check.conclusion === "success"
      )
  ).toBe(false);
  expect(Object.keys(fx.store.read()?.work ?? {})).toHaveLength(0);
  expect(fx.alarmAt()).toBeNull();
});

test("an unrelated PR arriving during publication cannot strand the earlier PR in pending", async () => {
  const fx = await coordinatorFixture();
  fx.control.queuePresent = false;
  const other = "d".repeat(40);
  const entered = Promise.withResolvers<undefined>();
  const release = Promise.withResolvers<undefined>();
  fx.control.beforeWrite = async (body) => {
    if (body.head_sha === HEAD) {
      fx.control.beforeWrite = undefined;
      entered.resolve(undefined);
      await release.promise;
    }
  };
  await fx
    .coordinator()
    .receive({ options: {}, sha: HEAD, source: "fixture:A" });
  const running = fx.coordinator().drain();
  await entered.promise;
  await fx
    .coordinator()
    .receive({ options: {}, sha: other, source: "fixture:B" });
  release.resolve(undefined);
  await running;
  await fx.coordinator().drain();
  expect(fx.posted.findLast((check) => check.head_sha === HEAD)).toMatchObject({
    conclusion: "success",
  });
  expect(fx.posted.findLast((check) => check.head_sha === other)).toMatchObject(
    { conclusion: "success" }
  );
  expect(Object.keys(fx.store.read()?.work ?? {})).toHaveLength(0);
});

test("failed oldest work rotates while candidate revocation and another PR proceed", async () => {
  const fx = await coordinatorFixture();
  await fx.deliver(candidateJob());
  const broken = "d".repeat(40);
  const healthy = "e".repeat(40);
  fx.control.failingSha = broken;
  fx.control.held = true;
  await fx
    .coordinator()
    .receive({ options: {}, sha: broken, source: "fixture:unavailable" });
  await fx
    .coordinator()
    .receive({ options: {}, sha: healthy, source: "fixture:healthy" });
  await fx.coordinator().receive(holdJob());
  await fx.coordinator().drain();
  expect(candidateWrites(fx.posted).at(-1)).toMatchObject({
    conclusion: "failure",
  });
  await fx.coordinator().drain();
  expect(
    fx.posted.findLast((check) => check.head_sha === healthy)
  ).toMatchObject({ conclusion: "success" });
  expect(fx.store.read()?.work[broken]).toBeDefined();
});

test("a saturated ordinary outbox retains known candidate invalidation independently", async () => {
  const fx = await coordinatorFixture();
  await fx.deliver(candidateJob());
  const coordinator = fx.coordinator();
  for (let index = 1; index <= MAX_PENDING_COMMITS; index += 1) {
    // oxlint-disable-next-line no-await-in-loop -- Deliveries model sequential durable admissions.
    await coordinator.receive({
      options: {},
      sha: index.toString(16).padStart(40, "0"),
      source: "fixture:ordinary",
    });
  }
  expect(
    coordinator.receive({
      options: {},
      sha: "e".repeat(40),
      source: "fixture:overflow",
    })
  ).rejects.toThrow("full");
  fx.control.queueAvailable = false;
  fx.control.held = true;
  await coordinator.receive(holdJob());
  await coordinator.drain();
  expect(candidateWrites(fx.posted).at(-1)).toMatchObject({
    status: "in_progress",
  });
  expect(fx.store.read()?.candidates[CANDIDATE]?.dirty).toBe(true);
  expect(Object.keys(fx.store.read()?.work ?? {})).toHaveLength(
    MAX_PENDING_COMMITS
  );
  expect(fx.alarmAt()).not.toBeNull();
});

test("readable pending source status revokes a previous ordinary pass during queue outage", async () => {
  const fx = await coordinatorFixture();
  fx.control.queuePresent = false;
  await fx.deliver({ options: {}, sha: HEAD, source: "fixture:ordinary" });
  fx.control.queueAvailable = false;
  fx.control.sourceState = "pending";
  await fx.deliver({
    options: { refreshHead: true },
    sha: HEAD,
    source: "github:status.pending",
  });
  expect(fx.posted.at(-1)).toMatchObject({
    head_sha: HEAD,
    status: "in_progress",
  });
  expect(fx.posted.at(-1)).not.toHaveProperty("conclusion");
  // The build's own status event ends the wait; only a slow read backs it up.
  expect(fx.store.read()?.work[HEAD]?.backstop).toBeDefined();
  expect(fx.alarmAt()).toBe(fx.clock.now + 60_000);
  fx.control.sourceState = "failure";
  await fx.deliver({
    options: { awaitFinal: true, refreshHead: true },
    sha: HEAD,
    source: "github:status.failure",
  });
  expect(fx.posted.at(-1)).toMatchObject({
    conclusion: "failure",
    head_sha: HEAD,
  });
  // A pass cannot be decided without the queue, so that work is retained.
  fx.control.sourceState = "success";
  const before = fx.posted.length;
  await fx.deliver({
    options: { awaitFinal: true, refreshHead: true },
    sha: HEAD,
    source: "github:status.success",
  });
  expect(fx.posted).toHaveLength(before);
  expect(fx.store.read()?.work[HEAD]).toBeDefined();
  expect(fx.alarmAt()).not.toBeNull();
});

test("a generated SHA associated with another ordinary PR stays in candidate classification", async () => {
  const fx = await coordinatorFixture();
  fx.control.candidateAlsoPr = true;
  fx.control.held = true;
  await fx.deliver(candidateJob());
  expect(candidateWrites(fx.posted).at(-1)).toMatchObject({
    conclusion: "failure",
  });
});

test("an absent candidate retires only after terminal invalidation is acknowledged", async () => {
  const fx = await coordinatorFixture();
  await fx.deliver(candidateJob());
  fx.control.queuePresent = false;
  await fx.deliver({ ...candidateJob(), options: { refreshAll: true } });
  expect(candidateWrites(fx.posted).at(-1)).toMatchObject({
    conclusion: "failure",
  });
  expect(fx.store.read()?.candidates[CANDIDATE]).toBeUndefined();
  expect(fx.alarmAt()).toBeNull();
});

test("a malformed queue head cannot retire the persisted candidate mapping", async () => {
  const fx = await coordinatorFixture();
  await fx.deliver(candidateJob());
  fx.control.queueHead = "malformed";
  await fx.deliver(holdJob());
  expect(candidateWrites(fx.posted).at(-1)).toMatchObject({
    status: "in_progress",
  });
  expect(fx.store.read()?.candidates[CANDIDATE]?.dirty).toBe(true);
  expect(fx.alarmAt()).not.toBeNull();
});

test("another PR's enqueue refreshes the existing singleton candidate", async () => {
  const fx = await coordinatorFixture();
  await fx.deliver(candidateJob());
  fx.control.secondEntrant = true;
  const response = await fx.send("pull_request", {
    action: "enqueued",
    pull_request: { head: { sha: "e".repeat(40) }, number: 99 },
  });
  expect(response.status).toBe(202);
  await Promise.all(fx.waiting);
  expect(candidateWrites(fx.posted).at(-1)).toMatchObject({
    conclusion: "failure",
  });
});

test("a permanently unwriteable old candidate cannot starve an unrelated PR", async () => {
  const fx = await coordinatorFixture();
  await fx.deliver(candidateJob());
  fx.control.beforeWrite = (body) =>
    body.head_sha === CANDIDATE
      ? Promise.reject(new Error("old candidate unavailable"))
      : Promise.resolve();
  await fx.coordinator().receive(holdJob());
  await fx
    .coordinator()
    .receive({ options: {}, sha: "e".repeat(40), source: "fixture:healthy" });
  await fx.coordinator().drain();
  await fx.coordinator().drain();
  expect(
    fx.posted.findLast((check) => check.head_sha === "e".repeat(40))
  ).toMatchObject({ conclusion: "success" });
  expect(fx.store.read()?.candidates[CANDIDATE]?.dirty).toBe(true);
});

test.each(["held", "draft"])(
  "a current ordinary PR %s revokes its green despite a queue outage",
  async (blocker) => {
    const fx = await coordinatorFixture();
    fx.control.queuePresent = false;
    await fx.deliver({ options: {}, sha: HEAD, source: "fixture:ordinary" });
    fx.control.queueAvailable = false;
    fx.control[blocker] = true;
    await fx.deliver(holdJob());
    expect(
      fx.posted.findLast((check) => check.head_sha === HEAD)
    ).toMatchObject({ conclusion: "failure" });
  }
);

test.each(["rulesAvailable", "queueAvailable"])(
  "unrelated work with %s unavailable invalidates the stored candidate",
  async (capability) => {
    const fx = await coordinatorFixture();
    await fx.deliver(candidateJob());
    fx.control[capability] = false;
    await fx.deliver({
      options: {},
      sha: "d".repeat(40),
      source: "fixture:unrelated",
    });
    expect(candidateWrites(fx.posted).at(-1)).toMatchObject({
      status: "in_progress",
    });
    expect(fx.store.read()?.candidates[CANDIDATE]?.dirty).toBe(true);
    expect(fx.alarmAt()).not.toBeNull();
  }
);

test("unrelated work with unsupported effective limits revokes an earlier candidate pass", async () => {
  const fx = await coordinatorFixture();
  await fx.deliver(candidateJob());
  const before = fx.posted.length;
  fx.control.maxEntriesToBuild = 2;
  await fx.deliver({
    options: {},
    sha: "d".repeat(40),
    source: "fixture:unrelated",
  });
  expect(candidateWrites(fx.posted).at(-1)).toMatchObject({
    conclusion: "failure",
  });
  expect(fx.posted[before]).toMatchObject({
    head_sha: CANDIDATE,
    status: "in_progress",
  });
});

test("a malformed source binding on unrelated work cannot retire a stored candidate", async () => {
  const fx = await coordinatorFixture();
  await fx.deliver(candidateJob());
  fx.control.queueSourceHead = "malformed";
  await fx.deliver({
    options: {},
    sha: "d".repeat(40),
    source: "fixture:unrelated",
  });
  expect(candidateWrites(fx.posted).at(-1)).toMatchObject({
    status: "in_progress",
  });
  expect(fx.store.read()?.candidates[CANDIDATE]?.dirty).toBe(true);
  expect(fx.alarmAt()).not.toBeNull();
});

test("an unbuilt null-head entry retains a stored candidate until identity is readable", async () => {
  const fx = await coordinatorFixture();
  await fx.deliver(candidateJob());
  fx.control.queueHead = null;
  await fx.deliver({
    options: {},
    sha: "d".repeat(40),
    source: "fixture:unrelated",
  });
  expect(
    fx.posted.findLast((check) => check.head_sha === "d".repeat(40))
  ).toMatchObject({
    conclusion: "success",
  });
  expect(candidateWrites(fx.posted).at(-1)).toMatchObject({
    status: "in_progress",
  });
  expect(fx.store.read()?.candidates[CANDIDATE]?.dirty).toBe(true);
  expect(fx.alarmAt()).not.toBeNull();
});

test("a waiting entry retains candidate revocation across restart and recovers when built", async () => {
  const fx = await coordinatorFixture();
  await fx.deliver(candidateJob());
  fx.control.queueHead = null;
  await fx.deliver(holdJob());
  const restarted = fx.restart();
  await restarted.recover();
  await restarted.drain();
  expect(candidateWrites(fx.posted).at(-1)).toMatchObject({
    status: "in_progress",
  });
  expect(fx.store.read()?.candidates[CANDIDATE]?.dirty).toBe(true);
  expect(fx.alarmAt()).not.toBeNull();
  fx.control.queueHead = CANDIDATE;
  fx.control.held = true;
  await restarted.drain();
  expect(candidateWrites(fx.posted).at(-1)).toMatchObject({
    conclusion: "failure",
  });
  expect(fx.store.read()?.candidates[CANDIDATE]).toBeDefined();
  expect(fx.alarmAt()).toBeNull();
});

test("a waiting entrant behind the live candidate keeps its pass (FOR-149)", async () => {
  const fx = await coordinatorFixture();
  await fx.deliver(candidateJob());
  fx.control.secondEntrant = "waiting";
  await fx.deliver({
    options: {},
    sha: "d".repeat(40),
    source: "fixture:unrelated",
  });
  await fx.deliver(candidateJob());
  expect(candidateWrites(fx.posted).at(-1)).toMatchObject({
    conclusion: "success",
  });
  expect(fx.store.read()?.candidates[CANDIDATE]?.dirty).toBe(false);
});

test("a stacked layer built behind the live candidate keeps its pass (FOR-150)", async () => {
  const fx = await coordinatorFixture();
  await fx.deliver(candidateJob());
  fx.control.secondEntrant = "stacked";
  const response = await fx.send("pull_request", {
    action: "enqueued",
    pull_request: { head: { sha: "e".repeat(40) }, number: 99 },
  });
  expect(response.status).toBe(202);
  await Promise.all(fx.waiting);
  expect(candidateWrites(fx.posted).at(-1)).toMatchObject({
    conclusion: "success",
  });
  expect(fx.store.read()?.candidates[CANDIDATE]?.dirty).toBe(false);
});

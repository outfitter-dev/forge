import { expect, test } from "bun:test";

import { MAX_LANDING_CONFIRMATIONS } from "../src/gate-service/candidate-landing.ts";
import {
  candidateJob,
  CANDIDATE,
  coordinatorFixture,
  holdJob,
} from "./gate-coordinator-fixture.ts";

type Fixture = Awaited<ReturnType<typeof coordinatorFixture>>;
const candidateWrites = (fx: Fixture) =>
  fx.posted.filter((body) => body.head_sha === CANDIDATE);
const merged = (fx: Fixture) => {
  fx.control.queuePresent = false;
  fx.control.closed = true;
  fx.control.merged = true;
  fx.control.mergeSha = CANDIDATE;
  fx.control.mergeAt = "2026-12-07T20:00:00Z";
  fx.control.mainSha = CANDIDATE;
};
const mainPush = () => ({
  options: { refreshAll: true },
  sha: CANDIDATE,
  source: "github:push.main",
});

test("a published pass, exact PR merge and later main push finish with success and cleanup", async () => {
  const fx = await coordinatorFixture();
  await fx.deliver(candidateJob());
  merged(fx);
  await fx.deliver(mainPush());
  expect(candidateWrites(fx).at(-1)).toMatchObject({ conclusion: "success" });
  expect(fx.store.read()?.candidates[CANDIDATE]).toBeUndefined();
  expect(fx.alarmAt()).toBeNull();
  const count = fx.posted.length;
  await fx.deliver(mainPush());
  await fx.deliver(holdJob());
  expect(fx.posted).toHaveLength(count);
});

test("verified merge identity remains valid after main advances again", async () => {
  const fx = await coordinatorFixture();
  await fx.deliver(candidateJob());
  merged(fx);
  fx.control.mainSha = "d".repeat(40);
  await fx.deliver(mainPush());
  expect(candidateWrites(fx).at(-1)).toMatchObject({ conclusion: "success" });
  expect(fx.alarmAt()).toBeNull();
});

test("removed open PR on its original base fails and stops retrying", async () => {
  const fx = await coordinatorFixture();
  await fx.deliver(candidateJob());
  fx.control.queuePresent = false;
  await fx.deliver(mainPush());
  expect(candidateWrites(fx).at(-1)).toMatchObject({
    conclusion: "failure",
    output: { summary: expect.stringContaining("removed-unmerged") },
  });
  expect(fx.store.read()?.candidates[CANDIDATE]).toBeUndefined();
  expect(fx.alarmAt()).toBeNull();
});

test.each([
  "wrong-commit",
  "bad-time",
  "future-time",
  "failed-build",
  "failed-source",
  "post-merge-build",
  "merge-before-build",
])("merge evidence %s cannot create a terminal pass", async (kind) => {
  const fx = await coordinatorFixture();
  await fx.deliver(candidateJob());
  merged(fx);
  if (kind === "wrong-commit") {
    fx.control.mergeSha = "d".repeat(40);
  }
  if (kind === "bad-time") {
    fx.control.mergeAt = "invalid";
  }
  if (kind === "future-time") {
    fx.control.mergeAt = "2026-12-07T20:01:00Z";
  }
  if (kind === "failed-build") {
    fx.control.candidateState = "failure";
  }
  if (kind === "post-merge-build") {
    fx.control.statusTime = "2026-12-07T20:00:01Z";
  }
  if (kind === "merge-before-build") {
    fx.control.mergeAt = "2026-12-07T19:59:50Z";
  }
  if (kind === "failed-source") {
    fx.control.sourceState = "failure";
  }
  await fx.deliver(mainPush());
  expect(candidateWrites(fx).at(-1)).toMatchObject({ conclusion: "failure" });
  expect(fx.alarmAt()).toBeNull();
});

test("a hold that invalidated the live candidate prevents promotion from an old pass", async () => {
  const fx = await coordinatorFixture();
  await fx.deliver(candidateJob());
  fx.control.held = true;
  await fx.deliver(holdJob());
  expect(candidateWrites(fx).at(-1)).toMatchObject({ conclusion: "failure" });
  merged(fx);
  await fx.deliver(mainPush());
  expect(candidateWrites(fx).at(-1)).toMatchObject({ conclusion: "failure" });
});

test("failed publication supplies no historical successful pass", async () => {
  const fx = await coordinatorFixture();
  fx.control.writesAvailable = false;
  await fx.deliver(candidateJob());
  expect(fx.store.read()?.candidates[CANDIDATE]?.passed).toBeUndefined();
  merged(fx);
  fx.control.writesAvailable = true;
  await fx.deliver(mainPush());
  expect(candidateWrites(fx).at(-1)).toMatchObject({ conclusion: "failure" });
});

test("failed PR confirmation survives restart and converges after APIs recover", async () => {
  const fx = await coordinatorFixture();
  await fx.deliver(candidateJob());
  merged(fx);
  fx.control.pullReadable = false;
  await fx.deliver(mainPush());
  expect(candidateWrites(fx).at(-1)).toMatchObject({ status: "in_progress" });
  expect(fx.alarmAt()).not.toBeNull();
  const restarted = fx.restart();
  await restarted.recover();
  fx.control.pullReadable = true;
  await restarted.drain();
  expect(candidateWrites(fx).at(-1)).toMatchObject({ conclusion: "success" });
  expect(fx.alarmAt()).toBeNull();
});

test("main at the candidate retries lagging merge state then confirms exact landing", async () => {
  const fx = await coordinatorFixture();
  await fx.deliver(candidateJob());
  fx.control.queuePresent = false;
  fx.control.mainSha = CANDIDATE;
  await fx.deliver(mainPush());
  expect(candidateWrites(fx).at(-1)).toMatchObject({ status: "in_progress" });
  expect(fx.alarmAt()).not.toBeNull();
  merged(fx);
  await fx.coordinator().drain();
  expect(candidateWrites(fx).at(-1)).toMatchObject({ conclusion: "success" });
  expect(fx.alarmAt()).toBeNull();
});

test("ambiguous main-tip proof cannot leave an endless confirmation alarm", async () => {
  const fx = await coordinatorFixture();
  await fx.deliver(candidateJob());
  fx.control.queuePresent = false;
  fx.control.mainSha = CANDIDATE;
  await fx.deliver(mainPush());
  for (let attempt = 0; attempt <= MAX_LANDING_CONFIRMATIONS; attempt += 1) {
    // oxlint-disable-next-line no-await-in-loop -- Each alarm attempt must observe the preceding durable result.
    await fx.coordinator().drain();
  }
  expect(candidateWrites(fx).at(-1)).toMatchObject({ conclusion: "failure" });
  expect(fx.store.read()?.candidates[CANDIDATE]).toBeUndefined();
  expect(fx.alarmAt()).toBeNull();
});

test("a closed unmerged removed candidate fails and cleans up", async () => {
  const fx = await coordinatorFixture();
  await fx.deliver(candidateJob());
  fx.control.queuePresent = false;
  fx.control.closed = true;
  await fx.deliver(mainPush());
  expect(candidateWrites(fx).at(-1)).toMatchObject({
    conclusion: "failure",
    output: { summary: expect.stringContaining("closed-unmerged") },
  });
  expect(fx.store.read()?.candidates[CANDIDATE]).toBeUndefined();
  expect(fx.alarmAt()).toBeNull();
});

test("inconsistent exact PR identity keeps revocation and retry, never a new green", async () => {
  const fx = await coordinatorFixture();
  await fx.deliver(candidateJob());
  merged(fx);
  fx.control.queueSourceHead = "d".repeat(40);
  await fx.deliver(mainPush());
  expect(candidateWrites(fx).at(-1)).toMatchObject({ status: "in_progress" });
  expect(fx.alarmAt()).not.toBeNull();
  expect(fx.store.read()?.candidates[CANDIDATE]?.dirty).toBe(true);
});

test("a late failed rebuild during terminal publication prevents an older success winning", async () => {
  const fx = await coordinatorFixture();
  await fx.deliver(candidateJob());
  merged(fx);
  fx.control.beforeWrite = async (body) => {
    if (body.head_sha === CANDIDATE && body.conclusion === "success") {
      fx.control.beforeWrite = undefined;
      fx.control.sourceState = "failure";
      await fx.coordinator().receive(holdJob());
    }
  };
  await fx.deliver(mainPush());
  await fx.coordinator().drain();
  await fx.coordinator().drain();
  expect(candidateWrites(fx).at(-1)).toMatchObject({ conclusion: "failure" });
  expect(fx.alarmAt()).toBeNull();
});

test("same-second merge evidence is not compared against a millisecond acknowledgment clock", async () => {
  const fx = await coordinatorFixture();
  const now = fx.deps.now();
  fx.deps.now = () => now + 100;
  await fx.deliver(candidateJob());
  merged(fx);
  await fx.deliver(mainPush());
  expect(candidateWrites(fx).at(-1)).toMatchObject({ conclusion: "success" });
  expect(fx.alarmAt()).toBeNull();
});

test("a delayed successful-write acknowledgment after merge still reconciles", async () => {
  const fx = await coordinatorFixture();
  const now = fx.deps.now();
  fx.control.beforeWrite = (body) => {
    if (body.conclusion === "success") {
      fx.control.beforeWrite = undefined;
      merged(fx);
      fx.deps.now = () => now + 1100;
    }
    return Promise.resolve();
  };
  await fx.deliver(candidateJob());
  await fx.coordinator().drain();
  expect(candidateWrites(fx).at(-1)).toMatchObject({ conclusion: "success" });
  expect(fx.store.read()?.candidates[CANDIDATE]).toBeUndefined();
  expect(fx.alarmAt()).toBeNull();
});

test("stale queue listings after terminal cleanup cannot re-red a landed SHA", async () => {
  const fx = await coordinatorFixture();
  await fx.deliver(candidateJob());
  merged(fx);
  await fx.deliver(mainPush());
  const count = fx.posted.length;
  fx.control.queuePresent = true;
  fx.control.queueRulePresent = true;
  await fx.deliver(candidateJob());
  fx.control.mainSha = "b".repeat(40);
  await fx.deliver(mainPush());
  expect(fx.posted).toHaveLength(count);
  expect(fx.alarmAt()).toBeNull();
});

test("an invalid stale listing can confirm landing without disappearing first", async () => {
  const fx = await coordinatorFixture();
  await fx.deliver(candidateJob());
  merged(fx);
  fx.control.queuePresent = true;
  fx.control.queueRulePresent = true;
  await fx.deliver(mainPush());
  expect(candidateWrites(fx).at(-1)).toMatchObject({ conclusion: "success" });
  expect(fx.store.read()?.candidates[CANDIDATE]).toBeUndefined();
  expect(fx.alarmAt()).toBeNull();
});

test("unknown already-merged candidates are skipped without synthesizing a pass", async () => {
  const fx = await coordinatorFixture();
  merged(fx);
  fx.control.queuePresent = true;
  fx.control.queueRulePresent = true;
  await fx.deliver(candidateJob());
  expect(fx.posted).toHaveLength(0);
  expect(fx.alarmAt()).toBeNull();
});

test("an overlapping duplicate during terminal publication converges without losing landing", async () => {
  const fx = await coordinatorFixture();
  await fx.deliver(candidateJob());
  merged(fx);
  fx.control.beforeWrite = async (body) => {
    if (body.head_sha === CANDIDATE && body.conclusion === "success") {
      fx.control.beforeWrite = undefined;
      await fx.coordinator().receive(mainPush());
    }
  };
  await fx.deliver(mainPush());
  await fx.coordinator().drain();
  await fx.coordinator().drain();
  expect(candidateWrites(fx).at(-1)).toMatchObject({ conclusion: "success" });
  expect(fx.alarmAt()).toBeNull();
});

test("a pending candidate has no successful-publication evidence to promote", async () => {
  const fx = await coordinatorFixture();
  fx.control.candidateState = "pending";
  await fx.deliver(candidateJob());
  expect(fx.store.read()?.candidates[CANDIDATE]?.passed).toBeUndefined();
  merged(fx);
  fx.control.candidateState = "success";
  await fx.deliver(mainPush());
  expect(candidateWrites(fx).at(-1)).toMatchObject({ conclusion: "failure" });
  expect(fx.alarmAt()).toBeNull();
});

test("older durable records without acknowledged-publication evidence fail closed", async () => {
  const fx = await coordinatorFixture();
  await fx.deliver(candidateJob());
  const state = fx.store.read();
  const candidate = state?.candidates[CANDIDATE];
  if (state === undefined || candidate === undefined) {
    throw new Error("Fixture candidate missing");
  }
  delete candidate.passed;
  await fx.store.save(state, null);
  merged(fx);
  await fx.deliver(mainPush());
  expect(candidateWrites(fx).at(-1)).toMatchObject({ conclusion: "failure" });
  expect(fx.alarmAt()).toBeNull();
});

test("a confirmed exact landing survives an unavailable post-publication reread", async () => {
  const fx = await coordinatorFixture();
  await fx.deliver(candidateJob());
  merged(fx);
  fx.control.beforeWrite = (body) => {
    if (body.conclusion === "success") {
      fx.control.beforeWrite = undefined;
      fx.control.pullReadable = false;
    }
    return Promise.resolve();
  };
  await fx.deliver(mainPush());
  expect(candidateWrites(fx).at(-1)).toMatchObject({ conclusion: "success" });
  expect(fx.store.read()?.candidates[CANDIDATE]).toBeUndefined();
  expect(fx.alarmAt()).toBeNull();
});

test("uncertain live publication confirmation retains proof and retries to confirmed landing", async () => {
  const fx = await coordinatorFixture();
  fx.control.beforeWrite = (body) => {
    if (body.conclusion === "success") {
      fx.control.beforeWrite = undefined;
      merged(fx);
      fx.control.pullReadable = false;
    }
    return Promise.resolve();
  };
  await fx.deliver(candidateJob());
  expect(candidateWrites(fx).at(-1)).not.toMatchObject({
    conclusion: "success",
  });
  expect(fx.alarmAt()).not.toBeNull();
  expect(fx.store.read()?.candidates[CANDIDATE]?.passed).toBeDefined();
  fx.control.pullReadable = true;
  await fx.coordinator().drain();
  expect(candidateWrites(fx).at(-1)).toMatchObject({ conclusion: "success" });
  expect(fx.alarmAt()).toBeNull();
});

test.each(["source-head", "PR-number"])(
  "a listed merged candidate cannot reuse a pass after %s drift",
  async (kind) => {
    const fx = await coordinatorFixture();
    await fx.deliver(candidateJob());
    merged(fx);
    fx.control.queuePresent = true;
    fx.control.queueRulePresent = true;
    if (kind === "source-head") {
      fx.control.queueSourceHead = "d".repeat(40);
    } else {
      fx.control.queuePullNumber = 13;
      fx.control.pullNumber = 13;
    }
    await fx.deliver(mainPush());
    expect(candidateWrites(fx).at(-1)).toMatchObject({ status: "in_progress" });
    expect(fx.store.read()?.candidates[CANDIDATE]?.dirty).toBe(true);
    expect(
      fx.store.read()?.candidates[CANDIDATE]?.passed?.candidatePullNumber
    ).toBe(12);
    expect(
      fx.store.read()?.candidates[CANDIDATE]?.passed?.candidatePullHead
    ).toBe("a".repeat(40));
    expect(fx.alarmAt()).not.toBeNull();
  }
);

test("live queue identity drift cannot replace the earlier pass identity", async () => {
  const fx = await coordinatorFixture();
  await fx.deliver(candidateJob());
  fx.control.queueSourceHead = "d".repeat(40);
  await fx.deliver(candidateJob());
  expect(candidateWrites(fx).at(-1)).toMatchObject({ status: "in_progress" });
  expect(
    fx.store.read()?.candidates[CANDIDATE]?.passed?.candidatePullHead
  ).toBe("a".repeat(40));
  expect(fx.alarmAt()).not.toBeNull();
});

test("the first candidate recovers after a second entrant dequeues", async () => {
  const fx = await coordinatorFixture();
  await fx.deliver(candidateJob());
  fx.control.secondEntrant = true;
  const other = {
    options: { refreshAll: true },
    sha: "e".repeat(40),
    source: "github:pull_request.enqueued",
  };
  await fx.deliver(other);
  expect(candidateWrites(fx).at(-1)).toMatchObject({ conclusion: "failure" });
  expect(fx.store.read()?.candidates[CANDIDATE]).toBeDefined();
  fx.control.secondEntrant = false;
  await fx.deliver({ ...other, source: "github:pull_request.dequeued" });
  expect(candidateWrites(fx).at(-1)).toMatchObject({ conclusion: "success" });
  expect(fx.alarmAt()).toBeNull();
});

test("synchronize retires an absent old candidate when the same unmerged PR advances its head", async () => {
  const fx = await coordinatorFixture();
  await fx.deliver(candidateJob());
  fx.control.queuePresent = false;
  fx.control.queueSourceHead = "d".repeat(40);
  await fx.deliver({
    options: { refreshPull: 12 },
    sha: fx.control.queueSourceHead,
    source: "github:pull_request.synchronize",
  });
  expect(candidateWrites(fx).at(-1)).toMatchObject({
    conclusion: "failure",
    output: { summary: expect.stringContaining("superseded-head") },
  });
  expect(fx.store.read()?.candidates[CANDIDATE]).toBeUndefined();
  expect(fx.alarmAt()).toBeNull();
});

import { describe, expect, test } from "bun:test";

import type {
  AdmissionAttempt,
  AdmissionControllerDependencies,
  AdmissionControllerPolicy,
  AdmissionQueueReadback,
} from "../src/admission-controller-types.ts";
import { runAdmissionController } from "../src/admission-controller.ts";
import {
  admissionObservation,
  rawPull,
  rehearsal,
  rehearsalPolicy,
} from "./admission-rehearsal-fixtures.ts";
import { BASE, HEAD } from "./github-fixtures.ts";

const policy: AdmissionControllerPolicy = {
  ...rehearsalPolicy,
  expectedBase: BASE,
  expectedHead: HEAD,
  maxObservationAgeMs: 30_000,
  pullRequest: 12,
};

const fixture = () => {
  let attempt: AdmissionAttempt | null = null;
  let requests = 0;
  const input = rehearsal();
  const queue: AdmissionQueueReadback = {
    admissionRulesSatisfied: true,
    base: BASE,
    baseRef: "main",
    candidateBase: null,
    candidateHead: null,
    head: HEAD,
    mergeCommit: null,
    merged: false,
    pullRequest: 12,
    queueEntryId: null,
    queued: false,
    terminalChecks: "unavailable",
  };
  const control = { live: true, paused: false };
  const dependencies: AdmissionControllerDependencies = {
    control: () => Promise.resolve({ ...control }),
    enqueue: async (request) => {
      await request.beforeSend();
      requests += 1;
      queue.queued = true;
      queue.queueEntryId = "queue-entry-1";
      queue.candidateHead = "c".repeat(40);
      queue.candidateBase = BASE;
      return {
        queueEntryId: "queue-entry-1",
        requestId: request.requestId,
      };
    },
    now: () => Date.parse("2026-12-09T18:00:01Z"),
    observe: () => Promise.resolve(structuredClone(input)),
    readQueue: () => Promise.resolve({ ...queue }),
    withLock: (_subject, operation) =>
      operation({
        read: () => Promise.resolve(attempt && structuredClone(attempt)),
        write: (next) => {
          attempt = structuredClone(next);
          return Promise.resolve();
        },
      }),
  };
  return {
    control,
    dependencies,
    input,
    queue,
    requests: () => requests,
    saved: () => attempt,
  };
};

describe("bounded admission controller", () => {
  test("persists request intent before expected-head enqueue and reports only queued", async () => {
    const f = fixture();
    f.dependencies.enqueue = async (request) => {
      await request.beforeSend();
      expect(f.saved()?.phase).toBe("requesting");
      expect(request.expectedHeadOid).toBe(HEAD);
      expect(request.pullRequest).toBe(12);
      expect(f.saved()?.requestId).toBe(request.requestId);
      f.queue.queued = true;
      f.queue.queueEntryId = "queue-entry-1";
      return {
        queueEntryId: "queue-entry-1",
        requestId: request.requestId,
      };
    };
    const outcome = await runAdmissionController(policy, f.dependencies);
    expect(outcome.disposition).toBe("queued");
    expect(outcome.landingConfirmed).toBe(false);
  });

  test("read-only mode evaluates without persisting intent", async () => {
    const f = fixture();
    f.control.live = false;
    const outcome1 = await runAdmissionController(policy, f.dependencies);
    expect(outcome1.disposition).toBe("would-admit");
    expect(f.saved()).toBeNull();
    expect(f.requests()).toBe(0);
  });

  test("duplicate delivery reconciles the existing request", async () => {
    const f = fixture();
    const first = await runAdmissionController(policy, f.dependencies);
    const duplicate = await runAdmissionController(policy, f.dependencies);
    expect(duplicate.requestId).toBe(first.requestId);
    expect(duplicate.disposition).toBe("queued");
    expect(f.requests()).toBe(1);
  });

  test("a lost accepted response stays uncertain without another enqueue", async () => {
    const f = fixture();
    f.dependencies.enqueue = async (request) => {
      await request.beforeSend();
      f.queue.queued = true;
      throw new Error("response lost");
    };
    const first = await runAdmissionController(policy, f.dependencies);
    expect(first.disposition).toBe("reconcile-response");
    f.dependencies.enqueue = () => {
      throw new Error("must not retry");
    };
    const outcome2 = await runAdmissionController(policy, f.dependencies);
    expect(outcome2.disposition).toBe("reconcile-response");
  });

  test("lost response cannot attribute a later external queue or merge", async () => {
    const f = fixture();
    f.dependencies.enqueue = async (request) => {
      await request.beforeSend();
      throw new Error("response lost");
    };
    await runAdmissionController(policy, f.dependencies);
    f.queue.queued = true;
    f.queue.queueEntryId = "unrelated-manual-entry";
    const queued = await runAdmissionController(policy, f.dependencies);
    expect(queued.disposition).toBe("reconcile-response");
    expect(f.saved()?.queueEntryId).toBeNull();
    f.queue.queued = false;
    f.queue.merged = true;
    f.queue.mergeCommit = "c".repeat(40);
    f.queue.terminalChecks = "passed";
    const merged = await runAdmissionController(policy, f.dependencies);
    expect(merged.disposition).toBe("reconcile-response");
    expect(merged.landingConfirmed).toBe(false);
  });

  test("lost acknowledgement write preserves uncertainty despite later manual merge", async () => {
    const f = fixture();
    const originalLock = f.dependencies.withLock;
    f.dependencies.withLock = (subject, operation) =>
      originalLock(subject, (store) =>
        operation({
          read: store.read,
          write: (next) =>
            next.phase === "requesting"
              ? store.write(next)
              : Promise.reject(new Error("disk lost")),
        })
      );
    await expect(
      runAdmissionController(policy, f.dependencies)
    ).rejects.toThrow("disk lost");
    expect(f.saved()?.phase).toBe("requesting");
    f.dependencies.withLock = originalLock;
    f.queue.queued = false;
    f.queue.merged = true;
    f.queue.mergeCommit = "c".repeat(40);
    f.queue.terminalChecks = "passed";
    const outcome = await runAdmissionController(policy, f.dependencies);
    expect(outcome.disposition).toBe("reconcile-response");
    expect(outcome.landingConfirmed).toBe(false);
  });

  test("a different acknowledged queue entry becomes a terminal drop", async () => {
    const f = fixture();
    await runAdmissionController(policy, f.dependencies);
    f.queue.queueEntryId = "another-queue-entry";
    const outcome = await runAdmissionController(policy, f.dependencies);
    expect(outcome.disposition).toBe("dropped");
    expect(outcome.reasons).toContain("queue-entry-replaced");
    expect(f.saved()?.queueEntryId).toBe("queue-entry-1");
  });

  test("acknowledged entry can become visible after an initial absent read", async () => {
    const f = fixture();
    f.dependencies.enqueue = async (request) => {
      await request.beforeSend();
      return { queueEntryId: "delayed-entry", requestId: request.requestId };
    };
    const initial = await runAdmissionController(policy, f.dependencies);
    expect(initial.disposition).toBe("reconcile-response");
    expect(f.saved()?.phase).toBe("acknowledged");
    expect(f.saved()?.queueEntryId).toBe("delayed-entry");
    f.queue.queued = true;
    f.queue.queueEntryId = "delayed-entry";
    const visible = await runAdmissionController(policy, f.dependencies);
    expect(visible.disposition).toBe("queued");
    expect(visible.requestId).toEqual(initial.requestId);
  });

  test("acknowledged entry without a witnessed candidate cannot claim a later merge", async () => {
    const f = fixture();
    f.dependencies.enqueue = async (request) => {
      await request.beforeSend();
      return { queueEntryId: "entry-a", requestId: request.requestId };
    };
    await runAdmissionController(policy, f.dependencies);
    f.queue.merged = true;
    f.queue.mergeCommit = "c".repeat(40);
    f.queue.terminalChecks = "passed";
    const outcome = await runAdmissionController(policy, f.dependencies);
    expect(outcome.disposition).toBe("await-terminal-checks");
    expect(outcome.landingConfirmed).toBe(false);
    expect(f.saved()?.candidateHead).toBeNull();
  });

  test("entry A disappearing and entry B merging between polls cannot confirm landing", async () => {
    const f = fixture();
    await runAdmissionController(policy, f.dependencies);
    expect(f.saved()?.candidateHead).toBe("c".repeat(40));
    f.queue.queued = false;
    f.queue.queueEntryId = null;
    f.queue.merged = true;
    f.queue.mergeCommit = "d".repeat(40);
    f.queue.terminalChecks = "passed";
    const outcome = await runAdmissionController(policy, f.dependencies);
    expect(outcome.disposition).toBe("await-terminal-checks");
    expect(outcome.landingConfirmed).toBe(false);
    expect(f.saved()?.candidateHead).toBe("c".repeat(40));
  });

  test("a pending candidate can be witnessed later and a changed candidate fails closed", async () => {
    const f = fixture();
    f.dependencies.enqueue = async (request) => {
      await request.beforeSend();
      f.queue.queued = true;
      f.queue.queueEntryId = "entry-a";
      return {
        queueEntryId: "entry-a",
        requestId: request.requestId,
      };
    };
    await runAdmissionController(policy, f.dependencies);
    expect(f.saved()?.candidateHead).toBeNull();
    f.queue.candidateHead = "c".repeat(40);
    f.queue.candidateBase = BASE;
    const witnessed = await runAdmissionController(policy, f.dependencies);
    expect(witnessed.disposition).toBe("queued");
    expect(f.saved()?.candidateHead).toBe("c".repeat(40));
    f.queue.candidateHead = "d".repeat(40);
    const changed = await runAdmissionController(policy, f.dependencies);
    expect(changed.disposition).toBe("dropped");
    expect(changed.landingConfirmed).toBe(false);
    expect(f.saved()?.candidateHead).toBe("c".repeat(40));
  });

  test("uncertain absent response stays unresolved across invocations", async () => {
    const f = fixture();
    f.dependencies.enqueue = async (request) => {
      await request.beforeSend();
      throw new Error("network lost");
    };
    await runAdmissionController(policy, f.dependencies);
    f.dependencies.enqueue = () => {
      throw new Error("must not retry");
    };
    const outcome3 = await runAdmissionController(policy, f.dependencies);
    expect(outcome3.disposition).toBe("reconcile-response");
    expect(f.saved()?.phase).toBe("uncertain");
  });

  test("main advancing to the witnessed candidate waits for the PR merge readback", async () => {
    const f = fixture();
    await runAdmissionController(policy, f.dependencies);
    f.queue.queued = false;
    f.queue.queueEntryId = null;
    f.queue.base = "c".repeat(40);
    const lagged = await runAdmissionController(policy, f.dependencies);
    expect(lagged.disposition).toBe("await-terminal-checks");
    expect(lagged.landingConfirmed).toBe(false);
    expect(f.saved()?.phase).toBe("queued");
    f.queue.merged = true;
    f.queue.mergeCommit = "c".repeat(40);
    f.queue.terminalChecks = "passed";
    const confirmed = await runAdmissionController(policy, f.dependencies);
    expect(confirmed.disposition).toBe("landed");
    expect(confirmed.landingConfirmed).toBe(true);
  });

  test("a candidate from a wrong or missing approved base never confirms landing", async () => {
    await Promise.all(
      [null, "d".repeat(40)].map(async (candidateBase) => {
        const f = fixture();
        f.dependencies.enqueue = async (request) => {
          await request.beforeSend();
          f.queue.queued = true;
          f.queue.queueEntryId = "entry-a";
          f.queue.candidateHead = "c".repeat(40);
          f.queue.candidateBase = candidateBase;
          return { queueEntryId: "entry-a", requestId: request.requestId };
        };
        const rejected = await runAdmissionController(policy, f.dependencies);
        expect(rejected.disposition).toBe("dropped");
        expect(f.saved()?.candidateHead).toBeNull();
        f.queue.queued = false;
        f.queue.merged = true;
        f.queue.mergeCommit = "c".repeat(40);
        f.queue.candidateBase = BASE;
        f.queue.terminalChecks = "passed";
        const terminal = await runAdmissionController(policy, f.dependencies);
        expect(terminal.disposition).toBe("dropped");
        expect(terminal.landingConfirmed).toBe(false);
      })
    );
  });

  test("candidate base drift after initial binding remains a terminal failure", async () => {
    const f = fixture();
    await runAdmissionController(policy, f.dependencies);
    f.queue.candidateBase = "d".repeat(40);
    const drifted = await runAdmissionController(policy, f.dependencies);
    expect(drifted.disposition).toBe("dropped");
    f.queue.candidateBase = BASE;
    f.queue.queued = false;
    f.queue.merged = true;
    f.queue.mergeCommit = "c".repeat(40);
    f.queue.terminalChecks = "passed";
    const later = await runAdmissionController(policy, f.dependencies);
    expect(later.disposition).toBe("dropped");
    expect(later.landingConfirmed).toBe(false);
  });

  test("known provider preflight failure leaves no intent and permits a complete fresh evaluation", async () => {
    const f = fixture();
    const originalEnqueue = f.dependencies.enqueue;
    f.dependencies.enqueue = () =>
      Promise.reject(new Error("preflight changed"));
    const held = await runAdmissionController(policy, f.dependencies);
    expect(held.disposition).toBe("blocked");
    expect(f.saved()).toBeNull();
    let observations = 0;
    f.dependencies.observe = () => {
      observations += 1;
      return Promise.resolve(structuredClone(f.input));
    };
    f.dependencies.enqueue = originalEnqueue;
    const refreshed = await runAdmissionController(policy, f.dependencies);
    expect(refreshed.disposition).toBe("queued");
    expect(observations).toBe(1);
    expect(f.requests()).toBe(1);
  });

  test("expiry during intent fsync is recorded as provably unsent and may evaluate afresh", async () => {
    const f = fixture();
    const originalLock = f.dependencies.withLock;
    const originalNow = f.dependencies.now;
    f.dependencies.withLock = (subject, operation) =>
      originalLock(subject, (store) =>
        operation({
          read: store.read,
          write: async (next) => {
            await store.write(next);
            if (next.phase === "requesting") {
              f.dependencies.now = () => Date.parse("2026-12-09T18:01:00Z");
            }
          },
        })
      );
    const held = await runAdmissionController(policy, f.dependencies);
    expect(held.disposition).toBe("blocked");
    expect(f.saved()?.phase).toBe("unsent");
    expect(f.requests()).toBe(0);
    f.dependencies.now = originalNow;
    f.dependencies.withLock = originalLock;
    const fresh = await runAdmissionController(policy, f.dependencies);
    expect(fresh.disposition).toBe("queued");
    expect(f.requests()).toBe(1);
  });

  test("a dropped candidate remains failed when later checks pass", async () => {
    const f = fixture();
    await runAdmissionController(policy, f.dependencies);
    f.queue.queued = false;
    f.queue.terminalChecks = "passed";
    const dropped = await runAdmissionController(policy, f.dependencies);
    expect(dropped.disposition).toBe("dropped");
    expect(dropped.landingConfirmed).toBe(false);
    const outcome4 = await runAdmissionController(policy, f.dependencies);
    expect(outcome4.disposition).toBe("dropped");
    expect(f.requests()).toBe(1);
  });

  test("a later external merge cannot revive a dropped candidate", async () => {
    const f = fixture();
    await runAdmissionController(policy, f.dependencies);
    f.queue.queued = false;
    await runAdmissionController(policy, f.dependencies);
    f.queue.merged = true;
    f.queue.mergeCommit = "c".repeat(40);
    f.queue.terminalChecks = "passed";
    const outcome = await runAdmissionController(policy, f.dependencies);
    expect(outcome.disposition).toBe("dropped");
    expect(outcome.landingConfirmed).toBe(false);
    expect(f.saved()?.phase).toBe("dropped");
  });

  test("pause blocks new requests while reconciling an existing merge", async () => {
    const f = fixture();
    f.control.paused = true;
    const outcome5 = await runAdmissionController(policy, f.dependencies);
    expect(outcome5.disposition).toBe("paused");
    f.control.paused = false;
    await runAdmissionController(policy, f.dependencies);
    f.control.paused = true;
    f.queue.queued = false;
    f.queue.merged = true;
    f.queue.mergeCommit = "c".repeat(40);
    f.queue.terminalChecks = "passed";
    const landed = await runAdmissionController(policy, f.dependencies);
    expect(landed.disposition).toBe("landed");
    expect(landed.mergeCommit).toBe("c".repeat(40));
    expect(landed.landingConfirmed).toBe(true);
  });

  test("merge with missing terminal checks remains unconfirmed", async () => {
    const f = fixture();
    await runAdmissionController(policy, f.dependencies);
    f.queue.queued = false;
    f.queue.merged = true;
    f.queue.mergeCommit = "c".repeat(40);
    const outcome6 = await runAdmissionController(policy, f.dependencies);
    expect(outcome6.disposition).toBe("await-terminal-checks");
  });

  test("changed head cannot recover or inherit an earlier request", async () => {
    const f = fixture();
    await runAdmissionController(policy, f.dependencies);
    f.queue.head = "d".repeat(40);
    const outcome7 = await runAdmissionController(policy, f.dependencies);
    expect(outcome7.reasons).toContain("attempt-head-changed");
    expect(f.requests()).toBe(1);
  });

  test("a persisted attempt must match the current permit before recovery", async () => {
    const f = fixture();
    await runAdmissionController(policy, f.dependencies);
    f.queue.queued = false;
    f.queue.merged = true;
    f.queue.mergeCommit = "c".repeat(40);
    f.queue.terminalChecks = "passed";
    const outcome = await runAdmissionController(
      { ...policy, expectedBase: "a".repeat(40) },
      f.dependencies
    );
    expect(outcome.disposition).toBe("blocked");
    expect(outcome.landingConfirmed).toBe(false);
    expect(outcome.reasons).toContain("attempt-subject-mismatch");
  });

  test("post-request readback must retain the named subject", async () => {
    const f = fixture();
    f.dependencies.enqueue = async (request) => {
      await request.beforeSend();
      f.queue.pullRequest = 99;
      f.queue.queued = true;
      f.queue.queueEntryId = "queue-entry-1";
      return {
        queueEntryId: "queue-entry-1",
        requestId: request.requestId,
      };
    };
    const outcome = await runAdmissionController(policy, f.dependencies);
    expect(outcome.disposition).toBe("blocked");
    expect(outcome.reasons).toContain("queue-subject-mismatch");
  });

  test("confirmed landing cannot be replaced with another passing merge SHA", async () => {
    const f = fixture();
    await runAdmissionController(policy, f.dependencies);
    f.queue.queued = false;
    f.queue.merged = true;
    f.queue.mergeCommit = "c".repeat(40);
    f.queue.terminalChecks = "passed";
    await runAdmissionController(policy, f.dependencies);
    f.queue.mergeCommit = "d".repeat(40);
    const outcome = await runAdmissionController(policy, f.dependencies);
    expect(outcome.disposition).toBe("blocked");
    expect(outcome.reasons).toContain("landing-readback-contradiction");
    expect(f.saved()?.mergeCommit).toBe("c".repeat(40));
  });

  test("permit binds both exact source revisions", async () => {
    const f = fixture();
    const outcome = await runAdmissionController(
      { ...policy, expectedBase: "a".repeat(40) },
      f.dependencies
    );
    expect(outcome.disposition).toBe("blocked");
    expect(f.requests()).toBe(0);
  });

  test("late base, head, queue or rule changes block", async () => {
    await Promise.all(
      [
        { base: "a".repeat(40) },
        { head: "b".repeat(40) },
        { queued: true },
        { admissionRulesSatisfied: false },
      ].map(async (change) => {
        const f = fixture();
        f.dependencies.observe = () => {
          Object.assign(f.queue, change);
          return Promise.resolve(f.input);
        };
        const outcome8 = await runAdmissionController(policy, f.dependencies);
        expect(outcome8.disposition).toBe("blocked");
        expect(f.requests()).toBe(0);
      })
    );
  });

  test("expired or future observation captures cannot authorize mutation", async () => {
    await Promise.all(
      ["2026-12-09T18:01:00Z", "2026-12-09T17:59:59Z"].map(async (now) => {
        const f = fixture();
        f.dependencies.now = () => Date.parse(now);
        const outcome9 = await runAdmissionController(policy, f.dependencies);
        expect(outcome9.reasons).toContain("observation-expired");
        expect(f.requests()).toBe(0);
      })
    );
  });

  test("late pause after collection blocks", async () => {
    const f = fixture();
    f.dependencies.observe = () => {
      f.control.paused = true;
      return Promise.resolve(f.input);
    };
    const outcome10 = await runAdmissionController(policy, f.dependencies);
    expect(outcome10.disposition).toBe("paused");
    expect(f.requests()).toBe(0);
  });

  test("hold, failing check, missing review and incomplete thread reads block", async () => {
    const held = admissionObservation();
    rawPull(held).labels = [{ name: "forge:hold" }];
    const failed = admissionObservation();
    failed.statuses = [{ context: "buildkite/check", state: "failure" }];
    const noReview = admissionObservation();
    noReview.review = null;
    const noThreads = admissionObservation();
    noThreads.threads = null;
    await Promise.all(
      [held, failed, noReview, noThreads].map(async (observation) => {
        const f = fixture();
        f.dependencies.observe = () =>
          Promise.resolve(rehearsal([observation]));
        const outcome11 = await runAdmissionController(policy, f.dependencies);
        expect(outcome11.disposition).toBe("blocked");
        expect(f.requests()).toBe(0);
      })
    );
  });

  test("pause or expiry during final provider reads prevents sending", async () => {
    await Promise.all(
      ["pause", "expiry"].map(async (change) => {
        const f = fixture();
        let sent = false;
        f.dependencies.enqueue = async (request) => {
          if (change === "pause") {
            f.control.paused = true;
          } else {
            f.dependencies.now = () => Date.parse("2026-12-09T18:01:00Z");
          }
          await request.beforeSend();
          sent = true;
          return {
            queueEntryId: "queue-entry-1",
            requestId: request.requestId,
          };
        };
        const outcome = await runAdmissionController(policy, f.dependencies);
        expect(outcome.disposition).toBe("blocked");
        expect(sent).toBe(false);
      })
    );
  });

  test("storage failure prevents request emission", async () => {
    const f = fixture();
    f.dependencies.withLock = (_subject, operation) =>
      operation({
        read: () => Promise.resolve(null),
        write: () => Promise.reject(new Error("disk unavailable")),
      });
    await expect(
      runAdmissionController(policy, f.dependencies)
    ).rejects.toThrow("disk unavailable");
    expect(f.requests()).toBe(0);
  });
});

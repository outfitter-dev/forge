import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import type {
  AdmissionAttempt,
  AdmissionQueueReadback,
} from "../src/admission-controller-types.ts";
import { pollAdmissionController } from "../src/admission-poll.ts";
import type { AdmissionDisposition } from "../src/admission-poll.ts";
import type { AdmissionObservation } from "../src/admission-rehearsal-types.ts";
import type {
  StackAdmissionControllerDependencies,
  StackAdmissionControllerPolicy,
  StackAdmissionLayerDependencies,
  StackAdmissionLayerTarget,
} from "../src/admission-stack-controller.ts";
import { runStackAdmissionController } from "../src/admission-stack-controller.ts";
import { readTrialStack } from "../src/admission-trial-authority.ts";
import { digest } from "../src/check-config.ts";
import {
  admissionObservation,
  rawPull,
  rawStatus,
  rehearsal,
  rehearsalPolicy,
  threadPull,
} from "./admission-rehearsal-fixtures.ts";
import { BASE, HEAD, threadResponse } from "./github-fixtures.ts";

const UPPER_HEAD = "3".repeat(40);
const TOP_HEAD = "4".repeat(40);
const MERGE_COMMIT = "c".repeat(40);
const FIXED_NOW = Date.parse("2026-12-09T18:00:01Z");

interface LayerState {
  target: StackAdmissionLayerTarget;
  observation: AdmissionObservation;
  queue: AdmissionQueueReadback;
  control: { live: boolean; paused: boolean };
  attempt: AdmissionAttempt | null;
  requests: number;
  locks: number;
  observations: number;
  deps: StackAdmissionLayerDependencies;
}

const makeLayer = (
  target: StackAdmissionLayerTarget,
  headRef: string
): LayerState => {
  const observation = admissionObservation(
    target.pullRequest,
    target.expectedHead,
    target.expectedBase,
    headRef,
    target.expectedBaseRef
  );
  const state: LayerState = {
    attempt: null,
    control: { live: true, paused: false },
    deps: {
      control: () => Promise.resolve({ ...state.control }),
      enqueue: async (request) => {
        await request.beforeSend();
        state.requests += 1;
        state.queue.queued = true;
        state.queue.queueEntryId = `queue-entry-${target.pullRequest}`;
        state.queue.candidateHead = MERGE_COMMIT;
        state.queue.candidateBase = target.expectedBase;
        return {
          queueEntryId: `queue-entry-${target.pullRequest}`,
          requestId: request.requestId,
        };
      },
      observe: () => {
        state.observations += 1;
        return Promise.resolve(rehearsal([state.observation]));
      },
      readQueue: () => Promise.resolve({ ...state.queue }),
      withLock: (_subject, operation) => {
        state.locks += 1;
        return operation({
          read: () =>
            Promise.resolve(state.attempt && structuredClone(state.attempt)),
          write: (next) => {
            state.attempt = structuredClone(next);
            return Promise.resolve();
          },
        });
      },
    },
    locks: 0,
    observation,
    observations: 0,
    queue: {
      admissionRulesSatisfied: true,
      base: target.expectedBase,
      baseRef: target.expectedBaseRef,
      candidateBase: null,
      candidateHead: null,
      head: target.expectedHead,
      mergeCommit: null,
      merged: false,
      pullRequest: target.pullRequest,
      queueEntryId: null,
      queued: false,
      terminalChecks: "unavailable",
    },
    requests: 0,
    target,
  };
  return state;
};

const twoLayerStack = () => {
  const lowerTarget: StackAdmissionLayerTarget = {
    expectedBase: BASE,
    expectedBaseRef: "main",
    expectedHead: HEAD,
    pullRequest: 12,
  };
  const upperTarget: StackAdmissionLayerTarget = {
    expectedBase: HEAD,
    expectedBaseRef: "lower",
    expectedHead: UPPER_HEAD,
    pullRequest: 13,
  };
  const lower = makeLayer(lowerTarget, "lower");
  const upper = makeLayer(upperTarget, "upper");
  const sharedControl = { live: true, paused: false };
  const policy: StackAdmissionControllerPolicy = {
    ...rehearsalPolicy,
    layers: [lowerTarget, upperTarget],
    maxObservationAgeMs: 30_000,
  };
  const dependencies: StackAdmissionControllerDependencies = {
    control: () => Promise.resolve({ ...sharedControl }),
    forLayer: (_layer, index) => (index === 0 ? lower.deps : upper.deps),
    now: () => FIXED_NOW,
  };
  const landLower = () => {
    lower.queue.queued = false;
    lower.queue.queueEntryId = null;
    lower.queue.merged = true;
    lower.queue.mergeCommit = MERGE_COMMIT;
    lower.queue.base = MERGE_COMMIT;
    lower.queue.terminalChecks = "passed";
  };
  return { dependencies, landLower, lower, policy, sharedControl, upper };
};

describe("stack-prefix admission controller", () => {
  test("eligible lower + failing upper admits only lower, classifies upper as blocked, then rebase-required after main advances", async () => {
    const stack = twoLayerStack();
    rawStatus(stack.upper.observation).state = "failure";

    const admitted = await runStackAdmissionController(
      stack.policy,
      stack.dependencies
    );
    expect(admitted.disposition).toBe("queued");
    expect(admitted.activePullRequest).toBe(12);
    expect(admitted.landingConfirmed).toBe(false);
    expect(stack.lower.requests).toBe(1);
    expect(stack.lower.locks).toBe(1);
    expect(stack.upper.requests).toBe(0);
    expect(stack.upper.locks).toBe(0);
    expect(admitted.layers[0]).toMatchObject({
      disposition: "queued",
      pullRequest: 12,
    });
    expect(admitted.layers[1]).toMatchObject({
      disposition: "blocked",
      landingConfirmed: false,
      pullRequest: 13,
      requestId: null,
    });
    expect(admitted.layers[1]?.reasons).toContain("checks-failed");

    stack.landLower();
    const landed = await runStackAdmissionController(
      stack.policy,
      stack.dependencies
    );
    expect(landed.disposition).toBe("landed");
    expect(landed.landingConfirmed).toBe(true);
    expect(landed.mergeCommit).toBe(MERGE_COMMIT);
    expect(stack.lower.requests).toBe(1);
    expect(stack.upper.requests).toBe(0);
    expect(landed.layers[0]).toMatchObject({
      disposition: "landed",
      landingConfirmed: true,
      mergeCommit: MERGE_COMMIT,
      pullRequest: 12,
    });
    expect(landed.layers[1]).toMatchObject({
      disposition: "rebase-required",
      landingConfirmed: false,
      pullRequest: 13,
      requestId: null,
    });
    expect(landed.layers[1]?.reasons).toContain("rebase-required");
  });

  test("upper auto-retargeted to main with stale merge-base still classifies as rebase-required after lower lands", async () => {
    const stack = twoLayerStack();
    await runStackAdmissionController(stack.policy, stack.dependencies);
    stack.landLower();
    stack.upper.observation = admissionObservation(
      13,
      UPPER_HEAD,
      MERGE_COMMIT,
      "upper",
      "main"
    );
    stack.upper.observation.mergeBase = BASE;

    const landed = await runStackAdmissionController(
      stack.policy,
      stack.dependencies
    );
    expect(landed.disposition).toBe("landed");
    expect(landed.layers[1]?.disposition).toBe("rebase-required");
    expect(landed.layers[1]?.reasons).toContain("rebase-required");
    expect(landed.layers[1]?.reasons).toContain("base-refresh-required");
    expect(landed.layers[1]?.reasons).not.toContain("stack-relation-mismatch");
    expect(stack.upper.requests).toBe(0);
  });

  test.each<[string, (o: AdmissionObservation) => void, string]>([
    [
      "draft upper",
      (o) => {
        rawPull(o).draft = true;
      },
      "draft",
    ],
    [
      "held upper",
      (o) => {
        rawPull(o).labels = [{ id: 9, name: "forge:hold" }];
      },
      "held",
    ],
    [
      "unresolved review thread on upper",
      (o) => {
        threadPull(o).reviewThreads = {
          nodes: [threadResponse()],
          pageInfo: { endCursor: null, hasNextPage: false },
        };
      },
      "review-thread-unresolved",
    ],
    [
      "missing independent review on upper",
      (o) => {
        o.review = null;
      },
      "independent-review-unavailable",
    ],
  ])(
    "%s blocks upper with exact reason while admitting only lower",
    async (_label, mutate, expectedReason) => {
      const stack = twoLayerStack();
      mutate(stack.upper.observation);

      const outcome = await runStackAdmissionController(
        stack.policy,
        stack.dependencies
      );
      expect(outcome.disposition).toBe("queued");
      expect(stack.lower.requests).toBe(1);
      expect(stack.upper.requests).toBe(0);
      expect(stack.upper.locks).toBe(0);
      expect(outcome.layers[1]?.disposition).toBe("blocked");
      expect(outcome.layers[1]?.reasons).toContain(expectedReason);
    }
  );

  test("eligible lower + eligible upper admits only lower and marks upper waiting-lower without concurrent enqueue", async () => {
    const stack = twoLayerStack();

    const first = await runStackAdmissionController(
      stack.policy,
      stack.dependencies
    );
    expect(first.disposition).toBe("queued");
    expect(stack.lower.requests).toBe(1);
    expect(stack.upper.requests).toBe(0);
    expect(stack.upper.locks).toBe(0);
    expect(first.layers[0]).toMatchObject({
      disposition: "queued",
      pullRequest: 12,
    });
    expect(first.layers[1]).toMatchObject({
      disposition: "waiting-lower",
      landingConfirmed: false,
      pullRequest: 13,
      reasons: ["waiting-for-lower-layer"],
      requestId: null,
    });

    const second = await runStackAdmissionController(
      stack.policy,
      stack.dependencies
    );
    expect(second.disposition).toBe("queued");
    expect(second.requestId).toBe(first.requestId);
    expect(stack.lower.requests).toBe(1);
    expect(stack.upper.requests).toBe(0);
    expect(second.layers[1]?.disposition).toBe("waiting-lower");

    stack.landLower();
    const third = await runStackAdmissionController(
      stack.policy,
      stack.dependencies
    );
    expect(third.disposition).toBe("landed");
    expect(third.layers[1]?.disposition).toBe("rebase-required");
    expect(stack.upper.requests).toBe(0);
  });

  test("three-layer stack admits only layer 0 and marks both upper layers waiting-lower then rebase-required", async () => {
    const baseStack = twoLayerStack();
    const topTarget: StackAdmissionLayerTarget = {
      expectedBase: UPPER_HEAD,
      expectedBaseRef: "upper",
      expectedHead: TOP_HEAD,
      pullRequest: 14,
    };
    const top = makeLayer(topTarget, "top");
    const layers = [...baseStack.policy.layers, topTarget];
    const policy: StackAdmissionControllerPolicy = {
      ...baseStack.policy,
      layers,
    };
    const allLayers = [baseStack.lower, baseStack.upper, top];
    const dependencies: StackAdmissionControllerDependencies = {
      ...baseStack.dependencies,
      forLayer: (_layer, index) => {
        const entry = allLayers[index];
        if (!entry) {
          throw new Error(`unexpected layer ${index}`);
        }
        return entry.deps;
      },
    };

    const queued = await runStackAdmissionController(policy, dependencies);
    expect(queued.disposition).toBe("queued");
    expect(queued.layers.map((layer) => layer.disposition)).toEqual([
      "queued",
      "waiting-lower",
      "waiting-lower",
    ]);
    expect(baseStack.lower.requests).toBe(1);
    expect(baseStack.upper.requests).toBe(0);
    expect(top.requests).toBe(0);

    baseStack.landLower();
    const landed = await runStackAdmissionController(policy, dependencies);
    expect(landed.disposition).toBe("landed");
    expect(landed.layers.map((layer) => layer.disposition)).toEqual([
      "landed",
      "rebase-required",
      "rebase-required",
    ]);
    expect(baseStack.upper.requests).toBe(0);
    expect(top.requests).toBe(0);
  });

  test("operator pause pauses all layers immediately with zero mutations or observations", async () => {
    const stack = twoLayerStack();
    stack.sharedControl.paused = true;

    const outcome = await runStackAdmissionController(
      stack.policy,
      stack.dependencies
    );
    expect(outcome.disposition).toBe("paused");
    expect(outcome.reasons).toEqual(["operator-paused"]);
    expect(outcome.layers.map((layer) => layer.disposition)).toEqual([
      "paused",
      "paused",
    ]);
    expect(stack.lower.requests).toBe(0);
    expect(stack.upper.requests).toBe(0);
    expect(stack.lower.locks).toBe(0);
    expect(stack.lower.observations).toBe(0);
    expect(stack.upper.observations).toBe(0);
  });

  test("late operator pause during lower observation pauses all layers with zero mutations", async () => {
    const stack = twoLayerStack();
    const originalObserve = stack.lower.deps.observe;
    stack.lower.deps.observe = () => {
      stack.sharedControl.paused = true;
      return originalObserve();
    };

    const outcome = await runStackAdmissionController(
      stack.policy,
      stack.dependencies
    );
    expect(outcome.disposition).toBe("paused");
    expect(outcome.layers.map((layer) => layer.disposition)).toEqual([
      "paused",
      "paused",
    ]);
    expect(stack.lower.requests).toBe(0);
    expect(stack.upper.requests).toBe(0);
  });

  test("uncertain lower response stays reconcile-response without retrying and leaves upper untouched", async () => {
    const stack = twoLayerStack();
    stack.lower.deps.enqueue = async (request) => {
      await request.beforeSend();
      stack.lower.requests += 1;
      throw new Error("transport response lost");
    };

    const first = await runStackAdmissionController(
      stack.policy,
      stack.dependencies
    );
    expect(first.disposition).toBe("reconcile-response");
    expect(stack.lower.attempt?.phase).toBe("uncertain");
    expect(stack.lower.requests).toBe(1);
    expect(stack.upper.requests).toBe(0);
    expect(first.layers[1]?.disposition).toBe("waiting-lower");

    stack.lower.deps.enqueue = () => {
      throw new Error("must not auto-retry uncertain intent");
    };
    const second = await runStackAdmissionController(
      stack.policy,
      stack.dependencies
    );
    expect(second.disposition).toBe("reconcile-response");
    expect(stack.lower.requests).toBe(1);
    expect(stack.upper.requests).toBe(0);
    expect(second.layers[1]?.disposition).toBe("waiting-lower");
  });

  test("invalid stack policies fail closed with zero mutations", async () => {
    const baseStack = twoLayerStack();
    const invalidPolicies: StackAdmissionControllerPolicy[] = [
      { ...baseStack.policy, layers: [] },
      {
        ...baseStack.policy,
        layers: [
          { ...baseStack.lower.target, expectedBaseRef: "not-main" },
          baseStack.upper.target,
        ],
      },
      {
        ...baseStack.policy,
        layers: [
          baseStack.lower.target,
          { ...baseStack.upper.target, expectedBase: BASE },
        ],
      },
      {
        ...baseStack.policy,
        layers: [
          baseStack.lower.target,
          { ...baseStack.upper.target, pullRequest: 12 },
        ],
      },
    ];
    await Promise.all(
      invalidPolicies.map(async (invalidPolicy) => {
        const outcome = await runStackAdmissionController(
          invalidPolicy,
          baseStack.dependencies
        );
        expect(outcome.disposition).toBe("blocked");
        expect(outcome.reasons).toEqual(["stack-policy-invalid"]);
        expect(outcome.layers).toEqual([]);
      })
    );
    expect(baseStack.lower.requests).toBe(0);
    expect(baseStack.upper.requests).toBe(0);
  });

  test("clock advancing across upper observe does not false-expire fresh observations", async () => {
    const stack = twoLayerStack();
    let currentTime = Date.parse("2026-12-09T18:00:01Z");
    stack.dependencies.now = () => currentTime;
    const originalUpperObserve = stack.upper.deps.observe;
    stack.upper.deps.observe = () => {
      const nextObservedAt = "2026-12-09T18:00:02Z";
      stack.upper.observation.observedAt = nextObservedAt;
      if (stack.upper.observation.threads) {
        stack.upper.observation.threads.observedAt = nextObservedAt;
      }
      currentTime = Date.parse("2026-12-09T18:00:03Z");
      return originalUpperObserve();
    };

    const outcome = await runStackAdmissionController(
      stack.policy,
      stack.dependencies
    );
    expect(outcome.disposition).toBe("queued");
    expect(outcome.layers[1]?.disposition).toBe("waiting-lower");
    expect(outcome.layers[1]?.reasons).not.toContain("observation-expired");
  });

  test("upper targeting an unrelated branch at layer 0 head SHA blocks with stack-relation-mismatch", async () => {
    const stack = twoLayerStack();
    const unrelatedTarget: StackAdmissionLayerTarget = {
      ...stack.upper.target,
      expectedBaseRef: "unrelated-branch",
    };
    const unrelatedUpper = makeLayer(unrelatedTarget, "upper");
    const policy: StackAdmissionControllerPolicy = {
      ...stack.policy,
      layers: [stack.lower.target, unrelatedTarget],
    };
    const dependencies: StackAdmissionControllerDependencies = {
      ...stack.dependencies,
      forLayer: (_layer, index) =>
        index === 0 ? stack.lower.deps : unrelatedUpper.deps,
    };

    const first = await runStackAdmissionController(policy, dependencies);
    expect(first.disposition).toBe("queued");
    expect(first.layers[1]?.disposition).toBe("blocked");
    expect(first.layers[1]?.reasons).toContain("stack-relation-mismatch");
    expect(unrelatedUpper.requests).toBe(0);

    const second = await runStackAdmissionController(policy, dependencies);
    expect(second.disposition).toBe("queued");
    expect(second.layers[1]?.disposition).toBe("blocked");
    expect(second.layers[1]?.reasons).toContain("stack-relation-mismatch");
  });

  test("upper control error, stale observation, and revision mismatch degrade upper to blocked without dropping lower", async () => {
    const controlErrorStack = twoLayerStack();
    controlErrorStack.upper.deps.control = () =>
      Promise.reject(new Error("control read failed"));
    const controlErr = await runStackAdmissionController(
      controlErrorStack.policy,
      controlErrorStack.dependencies
    );
    expect(controlErr.disposition).toBe("queued");
    expect(controlErr.layers[1]?.disposition).toBe("blocked");
    expect(controlErr.layers[1]?.reasons).toContain("control-unavailable");

    const staleStack = twoLayerStack();
    staleStack.upper.observation.observedAt = "2026-12-09T17:59:00Z";
    if (staleStack.upper.observation.threads) {
      staleStack.upper.observation.threads.observedAt = "2026-12-09T17:59:00Z";
    }
    const stale = await runStackAdmissionController(
      staleStack.policy,
      staleStack.dependencies
    );
    expect(stale.disposition).toBe("queued");
    expect(stale.layers[1]?.disposition).toBe("blocked");
    expect(stale.layers[1]?.reasons).toContain("observation-expired");

    const mismatchStack = twoLayerStack();
    mismatchStack.upper.observation = admissionObservation(
      13,
      "9".repeat(40),
      HEAD,
      "upper",
      "lower"
    );
    const mismatch = await runStackAdmissionController(
      mismatchStack.policy,
      mismatchStack.dependencies
    );
    expect(mismatch.disposition).toBe("queued");
    expect(mismatch.layers[1]?.disposition).toBe("blocked");
    expect(mismatch.layers[1]?.reasons).toContain("permit-revision-mismatch");
  });
});

describe("protected trial stack manifest", () => {
  test("readTrialStack validates digest, expiry, chain, nullable upper review, and rejects symlinks or tampering", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "forge-stack-trial-"));
    try {
      const now = Date.now();
      const lowerReview = {
        base: BASE,
        complete: true,
        head: HEAD,
        independent: true,
        reference: "owner-review-12",
        verdict: "passed" as const,
      };
      const manifest = {
        expiresAt: new Date(now + 60_000).toISOString(),
        layers: [
          {
            expectedBase: BASE,
            expectedBaseRef: "main",
            expectedHead: HEAD,
            pullRequest: 12,
            review: lowerReview,
          },
          {
            expectedBase: HEAD,
            expectedBaseRef: "lower",
            expectedHead: UPPER_HEAD,
            pullRequest: 13,
            review: null,
          },
        ],
        repository: "outfitter-dev/forge",
        schemaVersion: 1,
      };
      const file = path.join(directory, "stack.json");
      const bytes = JSON.stringify(manifest);
      await writeFile(file, bytes);

      const loaded = await readTrialStack(file, digest(bytes), now);
      expect(loaded).not.toBeNull();
      expect(loaded?.layers).toHaveLength(2);
      expect(loaded?.layers[0]?.review).toEqual(lowerReview);
      expect(loaded?.layers[1]?.review).toBeNull();

      expect(await readTrialStack(file, "0".repeat(64), now)).toBeNull();
      expect(
        await readTrialStack(file, digest(bytes), now + 60_000)
      ).toBeNull();

      const link = path.join(directory, "stack-link.json");
      await symlink(file, link);
      expect(await readTrialStack(link, digest(bytes), now)).toBeNull();

      const invalidVariants = [
        {
          ...manifest,
          layers: [
            manifest.layers[0],
            { ...manifest.layers[1], expectedBase: BASE },
          ],
        },
        {
          ...manifest,
          layers: [
            manifest.layers[0],
            { ...manifest.layers[1], expectedBaseRef: "main" },
          ],
        },
        {
          ...manifest,
          layers: [
            manifest.layers[0],
            { ...manifest.layers[1], pullRequest: 12 },
          ],
        },
      ];
      await Promise.all(
        invalidVariants.map(async (variant, index) => {
          const raw = JSON.stringify(variant);
          const invalidFile = path.join(directory, `invalid-${index}.json`);
          await writeFile(invalidFile, raw);
          expect(
            await readTrialStack(invalidFile, digest(raw), now)
          ).toBeNull();
        })
      );

      await rm(file);
      expect(await readTrialStack(file, digest(bytes), now)).toBeNull();
    } finally {
      await rm(directory, { force: true, recursive: true });
    }
  });
});

describe("bounded admission poll helper", () => {
  test.each<AdmissionDisposition>([
    "landed",
    "dropped",
    "blocked",
    "paused",
    "would-admit",
  ])("stops immediately on terminal disposition %s", async (disposition) => {
    const sleeps: number[] = [];
    let calls = 0;
    const outcome = await pollAdmissionController(
      () => {
        calls += 1;
        return Promise.resolve({ disposition });
      },
      {
        intervalMs: 5000,
        maxPolls: 10,
        sleep: (ms) => {
          sleeps.push(ms);
          return Promise.resolve();
        },
      }
    );
    expect(outcome.polls).toBe(1);
    expect(outcome.stopReason).toBe("terminal-disposition");
    expect(outcome.final.disposition).toBe(disposition);
    expect(calls).toBe(1);
    expect(sleeps).toEqual([]);
  });

  test("stops fail-closed after maxUncertainPolls consecutive reconcile-response results", async () => {
    const sleeps: number[] = [];
    let calls = 0;
    const outcome = await pollAdmissionController(
      () => {
        calls += 1;
        return Promise.resolve({
          disposition: "reconcile-response" as const,
        });
      },
      {
        intervalMs: 1000,
        maxPolls: 10,
        sleep: (ms) => {
          sleeps.push(ms);
          return Promise.resolve();
        },
      }
    );
    expect(outcome.polls).toBe(2);
    expect(outcome.consecutiveUncertainPolls).toBe(2);
    expect(outcome.stopReason).toBe("uncertain-limit-reached");
    expect(outcome.final.disposition).toBe("reconcile-response");
    expect(calls).toBe(2);
    expect(sleeps).toEqual([1000]);
  });

  test("resets consecutive uncertain count when queued intervenes before landing", async () => {
    const sequence: AdmissionDisposition[] = [
      "reconcile-response",
      "queued",
      "reconcile-response",
      "await-terminal-checks",
      "landed",
    ];
    const sleeps: number[] = [];
    const outcome = await pollAdmissionController(
      (poll) => {
        const disposition = sequence[poll - 1];
        if (!disposition) {
          throw new Error(`unexpected poll ${poll}`);
        }
        return Promise.resolve({ disposition });
      },
      {
        intervalMs: 250,
        maxPolls: 10,
        maxUncertainPolls: 2,
        sleep: (ms) => {
          sleeps.push(ms);
          return Promise.resolve();
        },
      }
    );
    expect(outcome.polls).toBe(5);
    expect(outcome.stopReason).toBe("terminal-disposition");
    expect(outcome.final.disposition).toBe("landed");
    expect(sleeps).toEqual([250, 250, 250, 250]);
  });

  test("stops at maxPolls when remaining non-terminal and validates bounds", async () => {
    const sleeps: number[] = [];
    const outcome = await pollAdmissionController(
      () => Promise.resolve({ disposition: "queued" as const }),
      {
        intervalMs: 100,
        maxPolls: 3,
        sleep: (ms) => {
          sleeps.push(ms);
          return Promise.resolve();
        },
      }
    );
    expect(outcome.polls).toBe(3);
    expect(outcome.stopReason).toBe("max-polls-reached");
    expect(sleeps).toEqual([100, 100]);

    await expect(
      pollAdmissionController(
        () => Promise.resolve({ disposition: "queued" as const }),
        { intervalMs: 100, maxPolls: 0 }
      )
    ).rejects.toThrow("admission-poll-max-polls-invalid");
    await expect(
      pollAdmissionController(
        () => Promise.resolve({ disposition: "queued" as const }),
        { intervalMs: -1, maxPolls: 1 }
      )
    ).rejects.toThrow("admission-poll-interval-invalid");
    await expect(
      pollAdmissionController(
        () => Promise.resolve({ disposition: "queued" as const }),
        { intervalMs: 0, maxPolls: 2, maxUncertainPolls: 0 }
      )
    ).rejects.toThrow("admission-poll-uncertain-limit-invalid");
  });

  test("polls stack controller from queued through await-terminal-checks to landed and stops on rebase-required upper", async () => {
    const stack = twoLayerStack();
    const sleeps: number[] = [];
    const outcome = await pollAdmissionController(
      (poll) => {
        if (poll === 2) {
          stack.lower.queue.queued = false;
          stack.lower.queue.queueEntryId = null;
          stack.lower.queue.merged = true;
          stack.lower.queue.mergeCommit = MERGE_COMMIT;
          stack.lower.queue.terminalChecks = "pending";
        }
        if (poll === 3) {
          stack.landLower();
        }
        return runStackAdmissionController(stack.policy, stack.dependencies);
      },
      {
        intervalMs: 500,
        maxPolls: 10,
        sleep: (ms) => {
          sleeps.push(ms);
          return Promise.resolve();
        },
      }
    );
    expect(outcome.polls).toBe(3);
    expect(outcome.stopReason).toBe("terminal-disposition");
    expect(outcome.history.map((entry) => entry.disposition)).toEqual([
      "queued",
      "await-terminal-checks",
      "landed",
    ]);
    expect(outcome.final.layers[0]?.disposition).toBe("landed");
    expect(outcome.final.layers[1]?.disposition).toBe("rebase-required");
    expect(stack.lower.requests).toBe(1);
    expect(stack.upper.requests).toBe(0);
    expect(sleeps).toEqual([500, 500]);
  });
});

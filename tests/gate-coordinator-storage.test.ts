import { describe, expect, spyOn, test } from "bun:test";

import { GateCoordinator } from "../src/gate-service/coordinator.ts";
import type { CoordinatorState } from "../src/gate-service/coordinator.ts";
import worker from "../src/gate-service/worker-handler.ts";
import {
  MULTI_REPO_HEAD as HEAD,
  MULTI_REPO_NOW as NOW,
  multiRepoBaseEnv,
  signedMultiRepoWebhook,
} from "./gate-multi-repo-fixtures.ts";

describe("GateCoordinator storage failure recovery", () => {
  test("logs repository and recovers tail when store.read throws during drain", async () => {
    const state: CoordinatorState = {
      candidates: {},
      generation: 1,
      repository: "outfitter-dev/climb",
      version: 1,
      work: {},
    };
    let readCalls = 0;
    let shouldThrowOnRead = false;
    const logs: Record<string, unknown>[] = [];
    const coordinator = new GateCoordinator(
      {
        read: () => {
          readCalls += 1;
          if (shouldThrowOnRead) {
            throw new Error("transient sqlite read failure");
          }
          return structuredClone(state);
        },
        save: () => Promise.resolve(),
      },
      {
        env: multiRepoBaseEnv(),
        fetch: () => Promise.reject(new Error("should not fetch")),
        log: (entry) => {
          logs.push(entry);
        },
        now: () => NOW,
        sleep: () => Promise.resolve(),
        waitUntil: () => {},
      }
    );

    // Seed cached repository via a normal drain first.
    await coordinator.drain();
    const baselineReads = readCalls;

    shouldThrowOnRead = true;
    await expect(coordinator.drain()).rejects.toThrow(
      "transient sqlite read failure"
    );
    expect(logs).toContainEqual(
      expect.objectContaining({
        event: "gate.coordinator-storage-failed",
        repository: "outfitter-dev/climb",
      })
    );

    // Next drain recovers cleanly instead of short-circuiting on a rejected tail.
    shouldThrowOnRead = false;
    await coordinator.drain();
    expect(readCalls).toBeGreaterThan(baselineReads + 1);
  });

  test("seeds knownRepository during initial receive() before any drain()", async () => {
    let stored: CoordinatorState | undefined;
    let shouldThrowOnRead = false;
    const logs: Record<string, unknown>[] = [];
    const coordinator = new GateCoordinator(
      {
        read: () => {
          if (shouldThrowOnRead) {
            throw new Error("storage unavailable on first drain");
          }
          return stored === undefined ? undefined : structuredClone(stored);
        },
        save: (next) => {
          stored = structuredClone(next);
          return Promise.resolve();
        },
      },
      {
        env: multiRepoBaseEnv(),
        fetch: () => Promise.reject(new Error("should not fetch")),
        log: (entry) => {
          logs.push(entry);
        },
        now: () => NOW,
        sleep: () => Promise.resolve(),
        waitUntil: () => {},
      }
    );

    await coordinator.receive({
      options: {},
      repository: "outfitter-dev/climb",
      sha: HEAD,
      source: "github:status.pending",
    });

    shouldThrowOnRead = true;
    await expect(coordinator.drain()).rejects.toThrow(
      "storage unavailable on first drain"
    );
    expect(logs).toContainEqual(
      expect.objectContaining({
        event: "gate.coordinator-storage-failed",
        repository: "outfitter-dev/climb",
      })
    );
  });

  test("logs dispatched repository on gate.dispatch-failed in worker.fetch", async () => {
    const captured: string[] = [];
    const logSpy = spyOn(console, "log").mockImplementation((line: unknown) => {
      if (typeof line === "string") {
        captured.push(line);
      }
    });
    try {
      const response = await worker.fetch(
        signedMultiRepoWebhook("status", {
          context: "buildkite/climb-check",
          repository: { full_name: "outfitter-dev/climb" },
          sha: HEAD,
          state: "success",
        }),
        {
          ...multiRepoBaseEnv(),
          FORGE_GATE_COORDINATOR: {
            getByName: () => ({
              accept: () =>
                Promise.reject(
                  new Error("Forge coordinator is full; retry this delivery")
                ),
            }),
          },
        },
        { waitUntil: () => {} }
      );
      expect(response.status).toBe(503);
      const parsed = captured.map(
        (entry) => JSON.parse(entry) as Record<string, unknown>
      );
      expect(parsed).toContainEqual(
        expect.objectContaining({
          event: "gate.dispatch-failed",
          repository: "outfitter-dev/climb",
        })
      );
    } finally {
      logSpy.mockRestore();
    }
  });
});

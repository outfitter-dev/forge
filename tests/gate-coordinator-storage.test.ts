import { describe, expect, test } from "bun:test";

import { GateCoordinator } from "../src/gate-service/coordinator.ts";
import type { CoordinatorState } from "../src/gate-service/coordinator.ts";
import {
  MULTI_REPO_NOW as NOW,
  multiRepoBaseEnv,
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
});

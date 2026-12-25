import type { DurableObjectState } from "@cloudflare/workers-types/index.ts";
import { DurableObject } from "cloudflare:workers";

import { GateCoordinator } from "./coordinator.ts";
import type { CoordinatorState, CoordinatorStore } from "./coordinator.ts";
import type { GateJob } from "./gate.ts";
import { workerGateDeps } from "./worker-handler.ts";
import type { WorkerGateEnv } from "./worker-handler.ts";

/** One SQLite-backed object serializes one repository's main gate publications. */
export class ForgeGateCoordinator extends DurableObject<WorkerGateEnv> {
  private readonly coordinator: GateCoordinator;

  constructor(ctx: DurableObjectState, env: WorkerGateEnv) {
    super(ctx, env);
    const store: CoordinatorStore = {
      read: () => ctx.storage.kv.get<CoordinatorState>("coordinator"),
      save: async (state, alarmAt) => {
        // No await separates these writes. SQLite's storage output gate
        // commits the retained work and its alarm atomically.
        ctx.storage.kv.put("coordinator", state);
        await (alarmAt === null
          ? ctx.storage.deleteAlarm()
          : ctx.storage.setAlarm(alarmAt));
      },
    };
    this.coordinator = new GateCoordinator(store, workerGateDeps(env, ctx));
    void ctx.blockConcurrencyWhile(async () => {
      if ((await ctx.storage.getAlarm()) === null) {
        await this.coordinator.recover();
      }
    });
  }

  async accept(job: GateJob): Promise<void> {
    await this.coordinator.receive(job);
    this.ctx.waitUntil(this.coordinator.drain(job.sha));
  }

  override async alarm(): Promise<void> {
    await this.coordinator.drain();
  }
}

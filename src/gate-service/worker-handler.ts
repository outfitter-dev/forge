import { handleRequest } from "./gate.ts";
import type { GateDeps, GateEnv, GateJob } from "./gate.ts";

export interface GateCoordinatorNamespace {
  getByName: (name: string) => { accept: (job: GateJob) => Promise<void> };
}
export interface WorkerGateEnv extends GateEnv {
  FORGE_GATE_COORDINATOR?: GateCoordinatorNamespace;
}
export interface WaitUntilContext {
  waitUntil: (work: Promise<unknown>) => void;
}

export const workerGateDeps = (
  env: GateEnv,
  context: WaitUntilContext
): GateDeps => ({
  env,
  fetch: (input, init) =>
    fetch(input, { ...init, signal: AbortSignal.timeout(10_000) }),
  log: (event) => console.log(JSON.stringify(event)),
  now: () => Date.now(),
  sleep: (ms) =>
    // oxlint-disable-next-line promise/avoid-new -- Workers have no promise-returning timer.
    new Promise((resolve) => {
      setTimeout(resolve, ms);
    }),
  waitUntil: (work) => context.waitUntil(work),
});

export default {
  async fetch(
    request: Request,
    env: WorkerGateEnv,
    context: WaitUntilContext
  ): Promise<Response> {
    const deps = workerGateDeps(env, context);
    deps.dispatch = async (job) => {
      if (env.FORGE_GATE_COORDINATOR === undefined) {
        throw new Error("Forge gate coordinator is not configured");
      }
      await env.FORGE_GATE_COORDINATOR.getByName(
        `${env.FORGE_REPOSITORY}:main`
      ).accept(job);
    };
    try {
      return await handleRequest(request, deps);
    } catch (error) {
      deps.log({
        error: error instanceof Error ? error.message : String(error),
        event: "gate.dispatch-failed",
      });
      return Response.json(
        { error: "The gate delivery could not be retained; retry" },
        { status: 503 }
      );
    }
  },
};

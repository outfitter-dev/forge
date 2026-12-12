import { handleRequest } from "./gate.ts";
import type { GateDeps, GateEnv, GateJob } from "./gate.ts";
import { resolveRepositoryEnv } from "./repositories.ts";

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
  log: (event) => {
    console.log(JSON.stringify(event));
  },
  now: () => Date.now(),
  sleep: (ms) =>
    // oxlint-disable-next-line promise/avoid-new -- Workers have no promise-returning timer.
    new Promise((resolve) => {
      setTimeout(resolve, ms);
    }),
  waitUntil: (work) => {
    context.waitUntil(work);
  },
});

export default {
  async fetch(
    request: Request,
    env: WorkerGateEnv,
    context: WaitUntilContext
  ): Promise<Response> {
    const deps = workerGateDeps(env, context);
    let dispatchedRepository = env.FORGE_REPOSITORY;
    deps.dispatch = async (job) => {
      if (env.FORGE_GATE_COORDINATOR === undefined) {
        throw new Error("Forge gate coordinator is not configured");
      }
      const repository = job.repository ?? env.FORGE_REPOSITORY;
      dispatchedRepository = repository;
      if (resolveRepositoryEnv(env, repository) === null) {
        throw new Error("Repository is not configured for Forge gate");
      }
      await env.FORGE_GATE_COORDINATOR.getByName(`${repository}:main`).accept(
        job
      );
    };
    try {
      return await handleRequest(request, deps);
    } catch (error) {
      deps.log({
        error: error instanceof Error ? error.message : String(error),
        event: "gate.dispatch-failed",
        repository: dispatchedRepository,
      });
      return Response.json(
        { error: "The gate delivery could not be retained; retry" },
        { status: 503 }
      );
    }
  },
};

import { handleRequest } from "./gate.ts";
import type { GateEnv } from "./gate.ts";

interface WaitUntilContext {
  waitUntil: (work: Promise<unknown>) => void;
}

export default {
  fetch(
    request: Request,
    env: GateEnv,
    context: WaitUntilContext
  ): Promise<Response> | Response {
    return handleRequest(request, {
      env,
      fetch: (input, init) => fetch(input, init),
      log: (event) => console.log(JSON.stringify(event)),
      now: () => Date.now(),
      sleep: (ms) =>
        // oxlint-disable-next-line promise/avoid-new -- Workers have no promise-returning timer.
        new Promise((resolve) => {
          setTimeout(resolve, ms);
        }),
      waitUntil: (work) => context.waitUntil(work),
    });
  },
};

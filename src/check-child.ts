import type { ChildProcess } from "node:child_process";

import type { CheckReceipt } from "./check-types.ts";

export const observeCheckChild = (
  child: ChildProcess,
  receipt: CheckReceipt
): Promise<void> => {
  const started = () => {
    receipt.admission = "started";
  };
  const failed = () => {
    child.off("spawn", started);
    receipt.admission = "not-started";
    receipt.outcome = "not-run";
    receipt.diagnostic = "command-start-failed";
  };
  // oxlint-disable-next-line promise/avoid-new -- Child process events have no native promise completion API.
  return new Promise<void>((resolve) => {
    child.once("spawn", started);
    child.once("error", failed);
    child.once("close", (code, signal) => {
      const finish = () => {
        child.off("spawn", started);
        child.off("error", failed);
        receipt.completion = "observed";
        receipt.exitCode = receipt.admission === "started" ? code : null;
        receipt.signal = signal ?? null;
        if (receipt.cancellation) {
          receipt.outcome = "canceled";
          receipt.diagnostic = "command-canceled";
        } else if (receipt.admission === "started") {
          const passed = code === 0 && signal === null;
          receipt.outcome = passed ? "passed" : "failed";
          receipt.diagnostic = passed
            ? "command-passed"
            : "command-failed-unclassified";
        }
        resolve();
      };
      // Bun can deliver exit and close before the queued spawn event for short
      // commands. Allow one turn for startup evidence without inferring it from exit.
      if (receipt.admission === "unknown") {
        setImmediate(finish);
      } else {
        finish();
      }
    });
  });
};

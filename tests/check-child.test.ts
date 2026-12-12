import { expect, test } from "bun:test";
import { ChildProcess } from "node:child_process";

import { observeCheckChild } from "../src/check-child.ts";
import { receiptExitCode } from "../src/run-check.ts";
import { receipt } from "./check-fixtures.ts";

const pending = () =>
  receipt({
    admission: "unknown",
    completion: "unknown",
    diagnostic: "execution-incomplete",
    exitCode: null,
    outcome: "unknown",
  });

test.each([0, 17])(
  "a close before spawn retains the observed exit %i",
  async (code) => {
    const child = new ChildProcess();
    const result = pending();
    const done = observeCheckChild(child, result);
    child.emit("exit", code, null);
    child.emit("close", code, null);
    process.nextTick(() => {
      child.emit("spawn");
    });
    await done;
    expect(result).toMatchObject({
      admission: "started",
      completion: "observed",
      diagnostic: code === 0 ? "command-passed" : "command-failed-unclassified",
      exitCode: code,
      outcome: code === 0 ? "passed" : "failed",
    });
    expect(receiptExitCode(result)).toBe(code === 0 ? 0 : 1);
    result.evidence = "changed";
    expect(receiptExitCode(result)).toBe(1);
  }
);

test("close alone never proves startup and a late spawn cannot rewrite a finished receipt", async () => {
  const child = new ChildProcess();
  const result = pending();
  const done = observeCheckChild(child, result);
  child.emit("close", 0, null);
  await done;
  child.emit("spawn");
  expect(result).toMatchObject({
    admission: "unknown",
    exitCode: null,
    outcome: "unknown",
  });
  expect(receiptExitCode(result)).toBe(1);
});

test("a startup error after close still prevents a successful exit", async () => {
  const child = new ChildProcess();
  const result = pending();
  const done = observeCheckChild(child, result);
  child.emit("close", 0, null);
  child.emit("error", new Error("could not start"));
  child.emit("spawn");
  await done;
  expect(result).toMatchObject({
    admission: "not-started",
    exitCode: null,
    outcome: "not-run",
  });
  expect(receiptExitCode(result)).toBe(2);
});

test("an ambiguous close cannot pass even after spawn", async () => {
  const child = new ChildProcess();
  const result = pending();
  const done = observeCheckChild(child, result);
  child.emit("spawn");
  child.emit("close", null, null);
  await done;
  expect(receiptExitCode(result)).toBe(1);
});

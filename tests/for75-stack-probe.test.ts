import { expect, test } from "bun:test";

test("FOR-75 controlled upper stack probe", () => {
  // This disposable rehearsal deliberately fails the hosted Linux check.
  expect(process.platform).toBe("darwin");
});

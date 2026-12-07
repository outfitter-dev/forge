import { expect, test } from "bun:test";

// FOR-40 deliberately fails on hosted Linux while local Darwin checks can publish the probe.
test("FOR-40 controlled stack qualification probe", () => {
  expect(process.platform).toBe("darwin");
});

import { expect, test } from "bun:test";

// FOR-40 starts green, then changes this expectation to fail on the hosted Linux lane.
test("FOR-40 controlled stack qualification probe", () => {
  expect(["darwin", "linux"]).toContain(process.platform);
});

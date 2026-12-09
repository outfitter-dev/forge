import { expect, test } from "bun:test";

test("FOR-121 controlled test failure", () => {
  expect(true).toBe(false);
});

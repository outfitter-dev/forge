import { expect, test } from "bun:test";

test("FOR-121 controlled type failure", () => {
  const value: number = "for-121-controlled-type-failure";
  expect(value).toBeDefined();
});

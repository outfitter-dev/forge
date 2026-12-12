import { expect, test } from "bun:test";

import {
  isLiteralFalse,
  isLiteralTrue,
} from "../src/evidence-validation-primitives.ts";

test("literal boolean predicates reject malformed truthy and falsy values", () => {
  expect(isLiteralTrue(true)).toBe(true);
  expect(isLiteralFalse(false)).toBe(true);

  for (const value of [false, 0, 1, "", "false", "true", null, undefined]) {
    expect(isLiteralTrue(value)).toBe(false);
  }
  for (const value of [true, 0, 1, "", "false", "true", null, undefined]) {
    expect(isLiteralFalse(value)).toBe(false);
  }
});

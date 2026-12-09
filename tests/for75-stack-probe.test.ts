import { expect, test } from "bun:test";

test("FOR-75 controlled upper stack probe", () => {
  expect(["darwin", "linux"]).toContain(process.platform);
});

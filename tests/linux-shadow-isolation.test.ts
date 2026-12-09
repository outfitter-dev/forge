import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { protectedTreeDigest } from "../qualification/linux-shadow/isolation.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { force: true, recursive: true });
  }
});
const fixture = () => {
  const root = mkdtempSync(path.join(tmpdir(), "forge-shadow-isolation-"));
  roots.push(root);
  writeFileSync(path.join(root, "input"), "original", { mode: 0o644 });
  return root;
};

test("immutable input fingerprints change when source bytes change", () => {
  const root = fixture();
  const uid = process.getuid?.() ?? -1;
  const before = protectedTreeDigest(root, [root], uid);
  writeFileSync(path.join(root, "input"), "changed");
  expect(protectedTreeDigest(root, [root], uid)).not.toBe(before);
});

test("refuses writable inputs and links outside the protected source", () => {
  const root = fixture();
  const uid = process.getuid?.() ?? -1;
  chmodSync(path.join(root, "input"), 0o666);
  expect(() => protectedTreeDigest(root, [root], uid)).toThrow(
    "changed outside"
  );
  chmodSync(path.join(root, "input"), 0o644);
  symlinkSync("/etc/hosts", path.join(root, "outside"));
  expect(() => protectedTreeDigest(root, [root], uid)).toThrow("links outside");
});

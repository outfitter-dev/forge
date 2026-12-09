import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { verifyShadowBunPin } from "../qualification/linux-shadow/invocation.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { force: true, recursive: true });
  }
});

test("the proposed and running Bun must both match the admitted base pin", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "forge-shadow-pin-"));
  roots.push(root);
  writeFileSync(path.join(root, ".bun-version"), `${Bun.version}\n`);
  await expect(verifyShadowBunPin(root, Bun.version)).resolves.toBeUndefined();
  await expect(verifyShadowBunPin(root, "0.0.0")).rejects.toThrow(
    "admitted Bun pin"
  );
  writeFileSync(path.join(root, ".bun-version"), "0.0.0\n");
  await expect(verifyShadowBunPin(root, Bun.version)).rejects.toThrow(
    "admitted Bun pin"
  );
});

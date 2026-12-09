import { describe, expect, test } from "bun:test";

import { linuxShadowPipeline } from "../qualification/linux-shadow/pipeline.ts";

describe("the report-only Linux shadow settings", () => {
  test("uses two independent settings-owned commands without checking out proposal hooks", () => {
    const revision = "a".repeat(40);
    const pipeline = linuxShadowPipeline(revision);
    expect(pipeline.steps.map((step) => step.key)).toEqual([
      "shadow-typecheck",
      "shadow-test",
    ]);
    for (const step of pipeline.steps) {
      expect(step.agents).toEqual({ queue: "linux-medium" });
      expect(step.checkout).toEqual({ skip: true });
      expect(step.command).toContain(`checkout --detach ${revision}`);
      expect(step.command).toContain("core.hooksPath=/dev/null");
      expect(step.command).not.toContain("pipeline upload");
      expect(step).not.toHaveProperty("plugins");
      expect(step).not.toHaveProperty("depends_on");
      expect(step).not.toHaveProperty("notify");
    }
  });

  test("refuses symbolic or shell-interpreted bootstrap revisions", () => {
    for (const revision of [
      "main",
      "HEAD",
      "a".repeat(39),
      "a; echo injected",
    ]) {
      expect(() => linuxShadowPipeline(revision)).toThrow(
        "full trusted commit"
      );
    }
  });
});

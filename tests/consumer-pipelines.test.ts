import { expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import path from "node:path";

const directory = path.join(import.meta.dir, "..", "pipelines");
const files = readdirSync(directory).filter((name) => /\.ya?ml$/u.test(name));

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Variables Buildkite would replace before the job starts. `$$` is escaped, `$(` is a shell substitution. */
const interpolatedVariables = (text: string): string[] =>
  text.replaceAll("$$", "").match(/\$\{?[A-Za-z_]\w*/gu) ?? [];

test("consumer pipelines exist", () => {
  expect(files.length).toBeGreaterThan(0);
});

test("the interpolation check tells escaped variables from bare ones", () => {
  expect(
    interpolatedVariables(`echo "$$PATH" $(id) $\${BASE:-main} $$(pwd)`)
  ).toEqual([]);
  expect(interpolatedVariables(`echo $PATH \${BASE:-main}`)).toEqual([
    "$PATH",
    "${BASE",
  ]);
});

for (const file of files) {
  test(`${file} keeps the rules for hosted consumer steps`, async () => {
    const text = await Bun.file(path.join(directory, file)).text();
    expect(interpolatedVariables(text)).toEqual([]);

    const pipeline: unknown = Bun.YAML.parse(text);
    if (!isRecord(pipeline) || !Array.isArray(pipeline.steps)) {
      throw new Error(`${file} has no steps`);
    }
    const steps: unknown[] = pipeline.steps;
    const keys = steps.map((step) => (isRecord(step) ? step.key : null));
    expect(new Set(keys).size).toBe(steps.length);

    for (const step of steps) {
      if (!isRecord(step) || typeof step.command !== "string") {
        throw new Error(`${file} has a step without a command`);
      }
      expect(step.key).toBeString();
      expect(step.timeout_in_minutes).toBeNumber();
      expect(step.agents).toEqual({ queue: "linux-medium" });
      expect(step).not.toHaveProperty("plugins");
      expect(step).not.toHaveProperty("soft_fail");
      expect(step.command).toStartWith("set -euo pipefail\n");
      expect(step.command).toContain("runuser -u ci -- env -i ");
      expect(step.command).toContain("bun install --frozen-lockfile");
      expect(step.command).not.toContain("pipeline upload");
    }
  });
}

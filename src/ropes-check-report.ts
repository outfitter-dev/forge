import { exitCodeOf } from "@ropes/core";
import { renderHuman } from "@ropes/core/render";

import { readRopesResult } from "./ropes-result.ts";

/** Show actual adapter outcomes from this scan, including clean steps. */
export const checkReport = (stdout: string): string => {
  const result = readRopesResult(stdout);
  const counts = new Map<string, number>();
  for (const step of result.steps) {
    const key = `${step.adapter} ${step.status}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const lines = [...counts.entries()]
    .toSorted(([a], [b]) => a.localeCompare(b))
    .map(
      ([key, count]) =>
        `forge ropes adapter=${JSON.stringify(key)} steps=${count}`
    );
  return [
    renderHuman(result, { verbose: true }),
    ...lines,
    `forge ropes result_exit=${exitCodeOf(result)}`,
  ].join("\n");
};

if (import.meta.main) {
  try {
    console.log(checkReport(await Bun.stdin.text()));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 2;
  }
}

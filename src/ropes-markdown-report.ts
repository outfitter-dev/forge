import path from "node:path";

import { exitCodeOf } from "@ropes/core";
import { renderHuman } from "@ropes/core/render";

import { readRopesResult } from "./ropes-result.ts";

export const markdownReport = (stdout: string, exitCode: number): string => {
  if (stdout.trim() === "") {
    throw new Error(
      `Ropes exited with code ${exitCode} without a check result.`
    );
  }

  const result = readRopesResult(stdout);
  if (exitCodeOf(result) !== exitCode) {
    throw new Error("Ropes exit code disagrees with the check result.");
  }
  return renderHuman(result, { verbose: true });
};

if (import.meta.main) {
  try {
    const child = Bun.spawnSync(
      [process.execPath, "run", "ropes:markdown", "--json"],
      {
        cwd: path.join(import.meta.dir, ".."),
        stderr: "inherit",
        stdout: "pipe",
      }
    );
    console.log(markdownReport(child.stdout.toString(), child.exitCode));
    process.exitCode = child.exitCode;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 2;
  }
}

import { readFile } from "node:fs/promises";
import path from "node:path";

import { captureBuildkiteProjectCheck } from "./buildkite-project-capture.ts";
import { isRecord } from "./github-response.ts";

const run = async () => {
  const [file, ...extra] = Bun.argv.slice(2);
  if (
    file === undefined ||
    file.length === 0 ||
    !path.isAbsolute(file) ||
    extra.length > 0
  ) {
    return 2;
  }
  try {
    const value: unknown = JSON.parse(await readFile(file, "utf-8"));
    if (
      !isRecord(value) ||
      typeof value.jobId !== "string" ||
      typeof value.repository !== "string" ||
      typeof value.head !== "string" ||
      typeof value.base !== "string" ||
      typeof value.projectRoot !== "string" ||
      typeof value.captureRoot !== "string" ||
      typeof value.launcher !== "string" ||
      typeof value.runner !== "string" ||
      typeof value.toolBin !== "string" ||
      typeof value.timeoutMs !== "number"
    ) {
      return 2;
    }
    const controller = new AbortController();
    const cancel = () => {
      controller.abort();
    };
    process.on("SIGINT", cancel);
    process.on("SIGTERM", cancel);
    try {
      const result = await captureBuildkiteProjectCheck(
        {
          base: value.base,
          captureRoot: value.captureRoot,
          head: value.head,
          jobId: value.jobId,
          launcher: value.launcher,
          projectRoot: value.projectRoot,
          repository: value.repository,
          runner: value.runner,
          timeoutMs: value.timeoutMs,
          toolBin: value.toolBin,
        },
        controller.signal
      );
      console.log(JSON.stringify(result));
      return result.status === "captured" ? result.capture.runnerExitCode : 1;
    } finally {
      process.off("SIGINT", cancel);
      process.off("SIGTERM", cancel);
    }
  } catch {
    console.error("Forge could not capture the project check.");
    return 2;
  }
};

process.exitCode = await run();

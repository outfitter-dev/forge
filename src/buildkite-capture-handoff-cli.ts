import {
  importBuildkiteProjectCapture,
  readBuildkiteProjectCapture,
} from "./buildkite-capture-store.ts";

const run = async (args: string[]) => {
  const [operation, root, jobId, digest, exitCode] = args;
  if (!root || !jobId) {
    return 2;
  }
  if (operation === "export" && args.length === 3) {
    const capture = await readBuildkiteProjectCapture(root, jobId);
    if (!capture) {
      return 1;
    }
    console.log(JSON.stringify(capture));
    return 0;
  }
  if (
    operation === "import" &&
    args.length === 5 &&
    digest &&
    exitCode &&
    /^(?:0|[1-9][0-9]{0,2})$/u.test(exitCode)
  ) {
    const imported = await importBuildkiteProjectCapture(root, jobId, {
      jobId,
      receiptSha256: digest,
      runnerExitCode: Number(exitCode),
    });
    return imported ? 0 : 1;
  }
  return 2;
};

process.exitCode = await run(Bun.argv.slice(2));
if (process.exitCode !== 0) {
  console.error("Forge could not complete the protected capture handoff.");
}

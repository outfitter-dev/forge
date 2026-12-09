import path from "node:path";

import { fullCommit } from "../../src/buildkite-job.ts";

/** The supervisor runs only on the admitted protected Linux process boundary. */
export const readShadowInvocation = () => {
  if (process.platform !== "linux" || process.getuid?.() !== 0) {
    throw new Error(
      "The shadow supervisor requires its protected Linux parent"
    );
  }
  const native = Bun.spawnSync(["/usr/bin/uname", "-m"], { env: {} });
  if (
    native.exitCode !== 0 ||
    native.stdout.toString().trim() !== "x86_64" ||
    process.arch !== "x64"
  ) {
    throw new Error("The hosted machine did not establish native Linux x64");
  }
  const [
    checkId,
    trustedRoot,
    projectRoot,
    dependencyRoot,
    launcher,
    outputRoot,
    revision,
  ] = Bun.argv.slice(2);
  if (
    Bun.argv.length !== 9 ||
    (checkId !== "typecheck" && checkId !== "test") ||
    !fullCommit(revision)
  ) {
    throw new Error("Invalid protected shadow invocation");
  }
  if (
    trustedRoot === undefined ||
    projectRoot === undefined ||
    dependencyRoot === undefined ||
    launcher === undefined ||
    outputRoot === undefined
  ) {
    throw new Error("Missing protected shadow paths");
  }
  if (
    ![trustedRoot, projectRoot, dependencyRoot, launcher, outputRoot].every(
      (value) => path.isAbsolute(value)
    )
  ) {
    throw new Error("Shadow supervisor paths must be absolute");
  }
  return {
    checkId,
    dependencyRoot,
    launcher,
    outputRoot,
    projectRoot,
    runnerRevision: revision,
    trustedRoot,
  };
};

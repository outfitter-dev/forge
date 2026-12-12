import path from "node:path";

import { buildkiteBootstrap } from "./buildkite-bootstrap.ts";
import {
  BUILDKITE_PIPELINE_USAGE,
  buildkitePipeline,
} from "./buildkite-pipeline.ts";
import { GATE_SYNOPSIS } from "./gate-arguments.ts";
import { gateExitCode } from "./gate-document.ts";
import { receiptExitCode, runCheck } from "./run-check.ts";
import { runGate } from "./run-gate.ts";
import {
  RELEASE_START_SYNOPSIS,
  runReleaseDispatch,
} from "./run-release-dispatch.ts";
import {
  RELEASE_ISSUE_SYNOPSIS,
  runReleaseIssue,
} from "./run-release-issue.ts";
import {
  RELEASE_PUBLISH_CHECK_SYNOPSIS,
  runReleasePublishCheck,
} from "./run-release-publish-check.ts";
import {
  RELEASE_RECONCILE_SYNOPSIS,
  runReleaseReconcile,
} from "./run-release-reconcile.ts";
import {
  RELEASE_VERSION_SYNOPSIS,
  runReleaseVersion,
} from "./run-release-version.ts";

const CHECK_USAGE =
  "Usage: forge check [--config <file>] [--base <commit-oid>] [--check <id>] [--hermetic]";

const inputError = (diagnostic: string): void => {
  console.log(
    JSON.stringify({
      diagnostic,
      kind: "forge-check-input-error",
      schemaVersion: 1,
    })
  );
  process.exitCode = 2;
};

const check = async (args: string[]): Promise<void> => {
  let config = "forge.json";
  let base: string | null = null;
  let hermetic = false;
  let checkId: string | undefined;
  const seen = new Set<string>();
  while (args.length > 0) {
    const flag = args.shift();
    if (typeof flag !== "string" || flag === "" || seen.has(flag)) {
      inputError(CHECK_USAGE);
      return;
    }
    seen.add(flag);
    if (flag === "--hermetic") {
      hermetic = true;
      continue;
    }
    const value = args.shift();
    if (typeof value !== "string" || value === "") {
      inputError(CHECK_USAGE);
      return;
    }
    if (flag === "--config") {
      config = value;
    } else if (flag === "--check") {
      checkId = value;
    } else if (flag === "--base") {
      base = value;
    } else {
      inputError(CHECK_USAGE);
      return;
    }
  }
  const receipt = await runCheck(
    process.cwd(),
    path.resolve(config),
    base,
    undefined,
    {
      ...(hermetic ? { hermetic: true } : {}),
      ...(checkId === undefined ? {} : { checkId }),
    }
  );
  console.log(JSON.stringify(receipt));
  process.exitCode = receiptExitCode(receipt);
};

const [command, ...args] = Bun.argv.slice(2);
if (command === "buildkite") {
  const [operation, ...pipelineArgs] = args;
  if (operation === "bootstrap") {
    const result = await buildkiteBootstrap({
      args: pipelineArgs,
      env: process.env,
      fetch,
    });
    process.exitCode = result.exitCode;
    if (result.exitCode === 0) {
      console.log(JSON.stringify(result.pipeline));
    } else {
      console.error(result.diagnostic);
    }
  } else {
    const pipeline =
      operation === "pipeline" ? buildkitePipeline(pipelineArgs) : null;
    if (pipeline === null) {
      console.error(BUILDKITE_PIPELINE_USAGE);
      process.exitCode = 2;
    } else {
      console.log(JSON.stringify(pipeline));
    }
  }
} else if (command === "check") {
  await check(args);
} else if (command === "gate") {
  const document = await runGate({
    args,
    cwd: process.cwd(),
    env: process.env,
  });
  console.log(JSON.stringify(document));
  process.exitCode = gateExitCode(document);
} else if (command === "release" && args[0] === "issue") {
  const document = await runReleaseIssue(args, {
    env: process.env,
    now: () => new Date(),
  });
  console.log(JSON.stringify(document));
  process.exitCode = document.kind === "forge-release-issue" ? 0 : 2;
} else if (command === "release" && args[0] === "start") {
  const document = await runReleaseDispatch(args, {
    env: process.env,
    fetch: globalThis.fetch,
    now: () => new Date(),
  });
  console.log(JSON.stringify(document));
  if (document.kind === "forge-release-start") {
    process.exitCode = document.dispatch?.status === "dispatched" ? 0 : 1;
  } else {
    process.exitCode = 2;
  }
} else if (command === "release" && args[0] === "publish-check") {
  const document = await runReleasePublishCheck(
    args,
    process.env,
    () => new Date()
  );
  console.log(JSON.stringify(document));
  if ("decision" in document) {
    process.exitCode = document.decision === "publish" ? 0 : 1;
  } else {
    process.exitCode = 2;
  }
} else if (command === "release" && args[0] === "reconcile") {
  const document = await runReleaseReconcile(args, {
    env: process.env,
    fetch: globalThis.fetch,
    now: () => Date.now(),
  });
  console.log(JSON.stringify(document));
  if (document.kind === "forge-release-reconcile") {
    process.exitCode = document.status === "published" ? 0 : 1;
  } else {
    process.exitCode = 2;
  }
} else if (command === "release") {
  const document = await runReleaseVersion(args);
  console.log(JSON.stringify(document));
  if ("decision" in document) {
    process.exitCode = document.decision === "pass" ? 0 : 1;
  } else {
    process.exitCode = 2;
  }
} else {
  inputError(
    `${CHECK_USAGE} | ${GATE_SYNOPSIS} | ${RELEASE_VERSION_SYNOPSIS} | ${RELEASE_ISSUE_SYNOPSIS} | ${RELEASE_START_SYNOPSIS} | ${RELEASE_PUBLISH_CHECK_SYNOPSIS} | ${RELEASE_RECONCILE_SYNOPSIS}`
  );
}

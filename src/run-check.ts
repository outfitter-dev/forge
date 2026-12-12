import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  CheckSelectionError,
  digest,
  readConfig,
  readRegularConfig,
  selectCheck,
} from "./check-config.ts";
import { verifyProjectCheckout } from "./check-project-admission.ts";
import type { ProjectAdmission } from "./check-project-admission.ts";
import { issuedCheckRoute } from "./check-route.ts";
import { git, observeSource } from "./check-source.ts";
import type { CheckReceipt } from "./check-types.ts";
import type { CheckSandboxContext } from "./evidence-types.ts";
import { writePrivateFile } from "./write-private-file.ts";

// A publication that fails leaves its temporary file in the receipt directory.
const persist = async (file: string, receipt: CheckReceipt): Promise<void> => {
  await writePrivateFile(
    file,
    `${JSON.stringify(receipt)}\n`,
    "leave-temporary"
  );
};

interface SandboxEnvironment {
  context: CheckSandboxContext;
  env: Record<string, string>;
  cleanup: () => Promise<void>;
}

const HERMETIC_LOCALE_KEYS = ["LANG", "LC_ALL", "TERM"] as const;

const createHermeticSandbox = async (
  toolPath?: string
): Promise<SandboxEnvironment> => {
  const root = await mkdtemp(path.join(tmpdir(), "forge-check-sandbox-"));
  const isolatedTmp = path.join(root, "tmp");
  const isolatedHome = path.join(root, "home");
  try {
    await chmod(root, 0o700);
    await mkdir(isolatedTmp, { mode: 0o700 });
    await mkdir(isolatedHome, { mode: 0o700 });
  } catch (error) {
    await rm(root, { force: true, recursive: true }).catch(() => {
      // Best-effort cleanup of partially initialized sandbox directory.
    });
    throw error;
  }
  const env: Record<string, string> = {
    HOME: isolatedHome,
    PATH: toolPath ?? process.env.PATH ?? "/usr/bin:/bin",
    TEMP: isolatedTmp,
    TMP: isolatedTmp,
    TMPDIR: isolatedTmp,
  };
  for (const key of HERMETIC_LOCALE_KEYS) {
    const value = process.env[key];
    if (value !== undefined && value !== "") {
      env[key] = value;
    }
  }
  const envKeysDigest = digest(JSON.stringify(Object.keys(env).toSorted()));
  return {
    cleanup: async () => {
      try {
        await rm(root, { force: true, recursive: true });
      } catch {
        // Best-effort temporary sandbox cleanup after execution.
      }
    },
    context: {
      envKeysDigest,
      isolatedTempRoot: true,
      mode: "hermetic",
      scrubbedEnv: true,
    },
    env,
  };
};

const execute = (
  root: string,
  command: string[],
  receipt: CheckReceipt,
  env?: Record<string, string>,
  launcher?: string
): Promise<void> =>
  // oxlint-disable-next-line promise/avoid-new -- Child process events have no native promise completion API.
  new Promise((resolve) => {
    const [executable, ...args] = command;
    if (!executable) {
      resolve();
      return;
    }
    // This is project code under the caller's authority, not a sandbox. No
    // privileged orchestration credentials may be supplied by the caller.
    const child = spawn(
      launcher ?? executable,
      launcher === undefined ? args : command,
      {
        cwd: root,
        detached: true,
        ...(env === undefined ? {} : { env }),
        stdio: ["ignore", 2, 2],
      }
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    const kill = (signal: NodeJS.Signals) => {
      if (child.pid) {
        try {
          process.kill(-child.pid, signal);
        } catch {
          // Completion below is authoritative; an already exited group is normal.
        }
      }
    };
    const cancel = (signal: "SIGINT" | "SIGTERM") => {
      receipt.cancellation = signal;
      kill(signal);
      timer ??= setTimeout(() => {
        kill("SIGKILL");
      }, 2000);
    };
    const interrupt = () => {
      cancel("SIGINT");
    };
    const terminate = () => {
      cancel("SIGTERM");
    };
    process.on("SIGINT", interrupt);
    process.on("SIGTERM", terminate);
    child.once("spawn", () => {
      receipt.admission = "started";
    });
    child.once("error", () => {
      receipt.admission = "not-started";
      receipt.outcome = "not-run";
      receipt.diagnostic = "command-start-failed";
    });
    child.once("close", (code, signal) => {
      // A leader can exit while same-group descendants ignore cancellation.
      // Terminate those descendants before retiring the escalation timer.
      if (receipt.cancellation) {
        kill("SIGKILL");
      }
      clearTimeout(timer);
      process.off("SIGINT", interrupt);
      process.off("SIGTERM", terminate);
      receipt.completion = "observed";
      receipt.exitCode = receipt.admission === "started" ? code : null;
      receipt.signal = signal;
      if (receipt.cancellation) {
        receipt.outcome = "canceled";
        receipt.diagnostic = "command-canceled";
      } else if (receipt.admission === "started") {
        receipt.outcome = code === 0 ? "passed" : "failed";
        receipt.diagnostic =
          code === 0 ? "command-passed" : "command-failed-unclassified";
      }
      resolve();
    });
  });

export const receiptExitCode = (receipt: CheckReceipt): number => {
  if (receipt.recording.state === "failed") {
    return 3;
  }
  if (receipt.cancellation !== null) {
    return 130;
  }
  if (receipt.outcome === "not-run") {
    return 2;
  }
  if (receipt.completion === "unknown") {
    return 4;
  }
  return receipt.outcome === "passed" && receipt.evidence === "stable" ? 0 : 1;
};

const observeAfterCheck = async (
  root: string,
  configFile: string,
  base: string | null,
  receipt: CheckReceipt,
  project?: ProjectAdmission
): Promise<void> => {
  try {
    const configBytes = await (project
      ? readRegularConfig(configFile)
      : readFile(configFile));
    receipt.configAfter = digest(configBytes);
    receipt.sourceAfter = observeSource(
      root,
      base,
      project?.toolPath,
      project?.launcher
    );
    receipt.evidence =
      receipt.configBefore === receipt.configAfter &&
      JSON.stringify(receipt.sourceBefore) ===
        JSON.stringify(receipt.sourceAfter)
        ? "stable"
        : "changed";
  } catch {
    receipt.evidence = "unknown";
  }
};

export interface RunCheckOptions {
  checkId?: string;
  hermetic?: boolean;
}

const createInitialReceipt = (): CheckReceipt => ({
  admission: "not-started",
  cancellation: null,
  cause: "unclassified",
  check: null,
  completion: "unknown",
  configAfter: null,
  configBefore: null,
  diagnostic: "config-invalid",
  durationMs: null,
  evidence: "unknown",
  exitCode: null,
  finishedAt: null,
  kind: "forge-check",
  outcome: "not-run",
  receiptId: randomUUID(),
  recording: { path: null, state: "failed" },
  repository: null,
  runtime: {
    arch: process.arch,
    bun: Bun.version,
    platform: process.platform,
  },
  schemaVersion: 1,
  signal: null,
  sourceAfter: null,
  sourceBefore: null,
  startedAt: new Date().toISOString(),
});

const prepareReceiptFile = async (
  query: (args: string[]) => string,
  receipt: CheckReceipt,
  recordingRoot?: string
): Promise<string | null> => {
  try {
    const directory =
      recordingRoot === undefined
        ? path.join(
            query(["rev-parse", "--absolute-git-dir"]).trim(),
            "forge-check",
            receipt.receiptId
          )
        : path.join(recordingRoot, receipt.receiptId);
    await mkdir(directory, { mode: 0o700, recursive: true });
    const file = path.join(directory, "receipt.json");
    receipt.recording = { path: file, state: "persisted" };
    return file;
  } catch {
    receipt.diagnostic = "receipt-write-failed";
    return null;
  }
};

const prepareCheckAdmission = async (
  root: string,
  configFile: string,
  base: string | null,
  receipt: CheckReceipt,
  query: (args: string[]) => string,
  project?: ProjectAdmission,
  checkId?: string
): Promise<string[]> => {
  if (project?.route !== undefined) {
    receipt.diagnostic = "route-admission-invalid";
    receipt.route = issuedCheckRoute(project.route);
  }
  receipt.diagnostic = "config-invalid";
  const { config, identity } = await readConfig(
    configFile,
    project !== undefined
  );
  receipt.configBefore = identity;
  receipt.repository = config.repository;
  const selected = selectCheck(config, checkId);
  receipt.check = {
    commandDigest: digest(JSON.stringify(selected.command)),
    id: selected.id,
  };
  receipt.diagnostic = "source-unavailable";
  if (query(["rev-parse", "--show-prefix"]).trim() !== "") {
    throw new Error("Invoke at repository root");
  }
  if (base !== null && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(base)) {
    throw new Error("Base must be an explicit commit object ID");
  }
  receipt.sourceBefore = observeSource(
    root,
    base,
    project?.toolPath,
    project?.launcher
  );
  if (project) {
    receipt.diagnostic = "project-admission-mismatch";
    verifyProjectCheckout(root, query, receipt, project);
  }
  return selected.command;
};

export const runCheck = async (
  root: string,
  configFile: string,
  base: string | null,
  project?: ProjectAdmission,
  options?: RunCheckOptions
): Promise<CheckReceipt> => {
  const { toolPath, launcher, recordingRoot } = project ?? {};
  const { hermetic, checkId } = options ?? {};
  const query = (args: string[]) => git(root, args, toolPath, launcher);
  const start = performance.now();
  const receipt = createInitialReceipt();
  const file = await prepareReceiptFile(query, receipt, recordingRoot);
  if (file === null) {
    return receipt;
  }
  try {
    if (hermetic && launcher !== undefined) {
      receipt.diagnostic = "sandbox-launcher-incompatible";
      throw new Error("The protected launcher owns its execution environment");
    }
    const command = await prepareCheckAdmission(
      root,
      configFile,
      base,
      receipt,
      query,
      project,
      checkId
    );
    if (hermetic) {
      receipt.diagnostic = "sandbox-setup-failed";
    }
    const sandbox = hermetic
      ? await createHermeticSandbox(toolPath)
      : undefined;
    if (sandbox) {
      receipt.sandbox = sandbox.context;
    }
    receipt.diagnostic = "execution-incomplete";
    receipt.admission = "unknown";
    receipt.outcome = "unknown";
    // Persist before admission: a crash in the spawn window cannot imply that
    // project code never ran. A leftover record never establishes completion.
    try {
      await persist(file, receipt);
    } catch {
      await sandbox?.cleanup();
      receipt.recording = { path: null, state: "failed" };
      receipt.admission = "not-started";
      receipt.outcome = "not-run";
      receipt.diagnostic = "receipt-write-failed";
      return receipt;
    }
    const childEnv =
      sandbox?.env ?? (toolPath === undefined ? undefined : { PATH: toolPath });
    try {
      await execute(root, command, receipt, childEnv, launcher);
    } finally {
      await sandbox?.cleanup();
    }
    await observeAfterCheck(root, configFile, base, receipt, project);
  } catch (error) {
    if (error instanceof CheckSelectionError) {
      receipt.diagnostic = error.diagnostic;
    }
    // Fixed codes cannot quote input, command output, credentials, or exceptions.
    if (receipt.admission === "not-started") {
      receipt.completion = "observed";
    }
  }
  receipt.finishedAt = new Date().toISOString();
  receipt.durationMs = Math.round(performance.now() - start);
  try {
    await persist(file, receipt);
  } catch {
    receipt.recording = { path: null, state: "failed" };
    receipt.diagnostic = "receipt-write-failed";
  }
  return receipt;
};

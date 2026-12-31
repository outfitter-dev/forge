import { afterEach, beforeAll, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { readBuildkiteProjectCapture } from "../src/buildkite-capture-store.ts";
import { captureBuildkiteProjectCheck } from "../src/buildkite-project-capture.ts";
import { BUILDKITE_MAX_RECEIPT_BYTES } from "../src/buildkite-project-receipt.ts";
import { digest } from "../src/check-config.ts";
import { configure, gitFixture, parsedReceipt } from "./check-fixtures.ts";
import { compiledProjectCheck } from "./compiled-project-check.ts";
import type { runProxyFixture } from "./tart-proxy-fixture.ts";

let runner = "";
beforeAll(() => {
  runner = compiledProjectCheck();
});

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { force: true, recursive: true });
  }
});

const prepare = (mode: Parameters<typeof runProxyFixture>[2], exit = 0) => {
  const root = mkdtempSync(path.join(tmpdir(), "forge-tart-fixture-"));
  roots.push(root);
  const projectRoot = path.join(root, "source");
  const captureRoot = path.join(root, "capture");
  for (const directory of [
    projectRoot,
    captureRoot,
    path.join(root, "guests"),
  ]) {
    mkdirSync(directory, { mode: 0o700 });
  }
  const git = (...args: string[]) => gitFixture(projectRoot, ...args);
  git("init", "-q", "-b", "proposal");
  git("commit", "--allow-empty", "-qm", "base");
  git("branch", "base");
  const base = git("rev-parse", "HEAD");
  configure(projectRoot, [
    "/bin/sh",
    "-c",
    mode === "wait"
      ? 'printf "%s" "$$" > .git/worker-pid && exec /bin/sleep 30'
      : `test ! -e host-only && test -z "$HOME$FORGE_GITHUB_TOKEN$BUILDKITE_AGENT_ACCESS_TOKEN" || exit 99
    exit ${exit}`,
  ]);
  git("add", "forge.json");
  git("commit", "-qm", "synthetic proposal");
  const head = git("rev-parse", "HEAD");
  writeFileSync(path.join(projectRoot, "host-only"), "untracked marker");
  git(
    "bundle",
    "create",
    path.join(root, "source.bundle"),
    "refs/heads/proposal",
    "refs/heads/base"
  );
  let executable = runner;
  if (mode === "signaled" || mode === "numeric") {
    executable = path.join(root, "fixture-runner");
    const finish = mode === "signaled" ? "kill -TERM $$" : "exit 143";
    writeFileSync(executable, `#!/bin/sh\nprintf '{}\\n'\n${finish}\n`, {
      mode: 0o700,
    });
  }
  const admission = {
    base,
    head,
    repository: "example/project",
    runner: executable,
    toolBin: "/usr/bin",
  };
  const launcher = path.join(root, "proxy");
  const entry = path.resolve(import.meta.dir, "tart-proxy-fixture.ts");
  // Capture stores every numeric exit, including 2 and 143. On a blocked
  // result only the disposable proxy signals itself, after awaiting teardown.
  writeFileSync(
    launcher,
    `#!${process.execPath}
import { runProxyFixture } from ${JSON.stringify(entry)};
const result = await runProxyFixture(${JSON.stringify(root)}, ${JSON.stringify(admission)}, ${JSON.stringify(mode)});
if (result.status === "exited") {
  process.exitCode = result.code;
} else {
  process.kill(process.pid, "SIGKILL");
}
`,
    { mode: 0o700 }
  );
  return {
    args: {
      ...admission,
      captureRoot,
      jobId: crypto.randomUUID(),
      launcher,
      projectRoot,
      timeoutMs: 10_000,
    },
    root,
  };
};

const expectDestroyed = (root: string) => {
  expect(readdirSync(path.join(root, "guests"))).toEqual([]);
  expect(existsSync(path.join(root, "destroyed"))).toBe(true);
};

test.each([0, 17])(
  "bundle checkout runs the compiled checker and preserves exit %i",
  async (exit) => {
    const { args, root } = prepare("check", exit);
    const result = await captureBuildkiteProjectCheck(args);
    expectDestroyed(root);
    if (result.status !== "captured") {
      throw new Error(result.reason);
    }
    const bytes = readFileSync(result.receiptFile);
    expect(bytes).toEqual(readFileSync(path.join(root, "expected")));
    expect(bytes.at(-1)).toBe(10);
    expect(result.capture).toEqual({
      jobId: args.jobId,
      receiptSha256: digest(bytes),
      runnerExitCode: exit === 0 ? 0 : 1,
    });
    expect(
      await readBuildkiteProjectCapture(args.captureRoot, args.jobId)
    ).toEqual(result.capture);
    const source = {
      base: args.base,
      dirty: false,
      head: args.head,
      mergeBase: args.base,
    };
    expect(parsedReceipt(bytes.toString())).toMatchObject({
      admission: "started",
      completion: "observed",
      evidence: "stable",
      exitCode: exit,
      outcome: exit === 0 ? "passed" : "failed",
      repository: args.repository,
      sourceAfter: source,
      sourceBefore: source,
    });
  }
);

test("a normal runner exit 143 remains distinct from termination by SIGTERM", async () => {
  const { args, root } = prepare("numeric");
  const result = await captureBuildkiteProjectCheck(args);
  expectDestroyed(root);
  expect(result).toMatchObject({
    capture: { receiptSha256: digest("{}\n"), runnerExitCode: 143 },
    status: "captured",
  });
});

test.each(["destroy-failed", "signaled"] as const)(
  "%s cannot publish a numeric runner exit or a receipt",
  async (mode) => {
    const { args, root } = prepare(mode);
    const result = await captureBuildkiteProjectCheck(args);
    expectDestroyed(root);
    if (mode === "destroy-failed") {
      expect(
        parsedReceipt(readFileSync(path.join(root, "expected"), "utf-8"))
          .outcome
      ).toBe("passed");
    }
    expect(result).toEqual({
      reason: "runner-signaled",
      status: "not-captured",
    });
    expect(readdirSync(args.captureRoot)).toEqual([]);
  }
);

test("the host keeps the exact limit without decoding runner bytes", async () => {
  const { args, root } = prepare("limit");
  const result = await captureBuildkiteProjectCheck(args);
  expectDestroyed(root);
  if (result.status !== "captured") {
    throw new Error(result.reason);
  }
  const expected = Buffer.alloc(BUILDKITE_MAX_RECEIPT_BYTES, 255);
  expect(readFileSync(result.receiptFile)).toEqual(expected);
  expect(result.capture.receiptSha256).toBe(digest(expected));
});

test("one extra byte withholds the record and removes the clone", async () => {
  const { args, root } = prepare("overflow");
  expect(await captureBuildkiteProjectCheck(args)).toEqual({
    reason: "output-limit",
    status: "not-captured",
  });
  expectDestroyed(root);
  expect(readdirSync(args.captureRoot)).toEqual([]);
});

const waitForWorker = async (root: string) => {
  const guests = path.join(root, "guests");
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const [id] = readdirSync(guests);
    const marker = path.join(
      guests,
      id ?? "",
      "checkout",
      ".git",
      "worker-pid"
    );
    if (existsSync(marker)) {
      const pid = Number(readFileSync(marker, "utf-8"));
      if (Number.isSafeInteger(pid) && pid > 0) {
        return pid;
      }
    }
    // oxlint-disable-next-line eslint/no-await-in-loop -- wait for the detached fixture to start
    await Bun.sleep(10);
  }
  throw new Error("Fixture worker did not start");
};

test.each(["canceled", "deadline"] as const)(
  "%s stops the compiled check's detached command and removes the fake clone",
  async (reason) => {
    const { args, root } = prepare("wait");
    const controller = new AbortController();
    const capture = captureBuildkiteProjectCheck(
      { ...args, timeoutMs: reason === "deadline" ? 3500 : args.timeoutMs },
      controller.signal
    );
    try {
      const pid = await waitForWorker(root);
      expect(process.kill(pid, 0)).toBe(true);
      if (reason === "canceled") {
        controller.abort();
      }
      expect(await capture).toEqual({ reason, status: "not-captured" });
      expectDestroyed(root);
      expect(readdirSync(args.captureRoot)).toEqual([]);
      expect(() => process.kill(pid, 0)).toThrow();
    } finally {
      controller.abort();
      await capture;
    }
  },
  15_000
);

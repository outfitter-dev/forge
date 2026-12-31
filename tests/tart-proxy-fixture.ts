import { appendFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import { launchTartProjectCheck } from "../qualification/tart-launcher.ts";
import type { TartBackend } from "../qualification/tart-launcher.ts";
import type { BuildkiteProjectLaunch } from "../src/buildkite-project-capture.ts";
import { BUILDKITE_MAX_RECEIPT_BYTES } from "../src/buildkite-project-receipt.ts";
import { gitFixture } from "./check-fixtures.ts";

type Mode =
  | "check"
  | "limit"
  | "overflow"
  | "wait"
  | "destroy-failed"
  | "numeric"
  | "signaled";
type Admission = Pick<
  BuildkiteProjectLaunch,
  "base" | "head" | "repository" | "runner" | "toolBin"
>;

/** Synthetic repositories only. Both sides run under the same test account. */
export const runProxyFixture = async (
  root: string,
  admission: Admission,
  mode: Mode
) => {
  const controller = new AbortController();
  const stop = () => {
    controller.abort();
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  const imageDigest = `sha256:${"d".repeat(64)}`;
  const guest = (id: string) => path.join(root, "guests", id);
  let worker: Bun.Subprocess | undefined;
  const backend: TartBackend = {
    boot() {
      return Promise.resolve();
    },
    clone(id) {
      mkdirSync(guest(id), { mode: 0o700 });
      return Promise.resolve(imageDigest);
    },
    async deliver(id, input, signal) {
      const directory = guest(id);
      await Bun.write(
        path.join(directory, "project.bundle"),
        new Response(input)
      );
      signal.throwIfAborted();
      gitFixture(
        directory,
        "clone",
        "-q",
        "-b",
        "proposal",
        "project.bundle",
        "checkout"
      );
    },
    async destroy(id) {
      if (worker && worker.exitCode === null && worker.signalCode === null) {
        // The compiled checker forwards termination to its own project group.
        worker.kill("SIGTERM");
        await worker.exited;
      }
      rmSync(guest(id), { force: true, recursive: true });
      writeFileSync(path.join(root, "destroyed"), id, { flag: "wx" });
      if (mode === "destroy-failed") {
        throw new Error("Simulated loss of cleanup confirmation");
      }
    },
    async run(id, job, stdout) {
      if (mode === "limit" || mode === "overflow") {
        stdout(new Uint8Array(BUILDKITE_MAX_RECEIPT_BYTES).fill(255));
        if (mode === "overflow") {
          stdout(new Uint8Array([10]));
        }
        return 0;
      }
      const child = Bun.spawn(
        [
          admission.runner,
          job.repository,
          job.head,
          job.base,
          admission.toolBin,
        ],
        {
          cwd: path.join(guest(id), "checkout"),
          detached: true,
          env: {},
          stderr: "inherit",
          stdin: "ignore",
          stdout: "pipe",
        }
      );
      worker = child;
      for await (const bytes of child.stdout) {
        if (!controller.signal.aborted) {
          appendFileSync(path.join(root, "expected"), bytes);
          stdout(bytes);
        }
      }
      await child.exited;
      if (child.signalCode !== null || child.exitCode === null) {
        throw new Error("No numeric runner exit");
      }
      return child.exitCode;
    },
  };

  return await launchTartProjectCheck(
    Bun.argv.slice(2),
    {
      ...admission,
      bundle: Bun.file(path.join(root, "source.bundle")).stream(),
      imageDigest,
    },
    backend,
    controller.signal,
    (chunk) => {
      process.stdout.write(chunk);
    }
  );
};

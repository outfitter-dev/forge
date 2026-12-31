import { randomUUID } from "node:crypto";

import { fullCommit } from "../src/buildkite-job.ts";
import { isBuildkitePath } from "../src/buildkite-path.ts";
import type { BuildkiteProjectLaunch } from "../src/buildkite-project-capture.ts";

type Subject = Pick<BuildkiteProjectLaunch, "repository" | "head" | "base">;
type TrustedLaunch = Subject & {
  runner: string;
  toolBin: string;
  imageDigest: string;
  bundle: ReadableStream<Uint8Array>;
};

type Stdout = (bytes: Uint8Array) => void;

/** Offline qualification only. Each id is private to one attempt, including partial clones. */
export interface TartBackend {
  /** Local, digest-only lookup. Return the observed source digest, or null if absent. */
  clone: (
    id: string,
    pin: string,
    signal: AbortSignal
  ) => Promise<string | null>;
  boot: (id: string, signal: AbortSignal) => Promise<void>;
  /** Stream a full Git bundle over exec stdin. No shared directory or host environment. */
  deliver: (
    id: string,
    bundle: ReadableStream<Uint8Array>,
    signal: AbortSignal
  ) => Promise<void>;
  /** Use the image's runner and tools with an empty environment. Keep stderr separate. */
  run: (
    id: string,
    job: Subject,
    stdout: Stdout,
    signal: AbortSignal
  ) => Promise<number>;
  /** Fence pending operations, stop and remove only this attempt, then confirm absence. */
  destroy: (id: string) => Promise<void>;
}

type Phase = "clone" | "boot" | "deliver" | "run" | "destroy";
type Failure =
  | "invalid-input"
  | "image-unavailable"
  | "canceled"
  | `${Phase}-failed`;
const blocked = (reason: Failure) => ({ reason, status: "blocked" as const });
type Result = ReturnType<typeof blocked> | { status: "exited"; code: number };

/**
 * Rehearse the proposed proxy with an independently admitted job. The host capture
 * owns the deadline, byte limit and digest. It signals the proxy on any forced stop.
 */
export const launchTartProjectCheck = async (
  argv: readonly string[],
  trusted: TrustedLaunch,
  backend: TartBackend,
  signal: AbortSignal,
  stdout: Stdout
): Promise<Result> => {
  const { base, bundle, head, imageDigest, repository, runner, toolBin } =
    trusted;
  const expected = [runner, repository, head, base, toolBin];
  if (
    argv.length !== expected.length ||
    !expected.every((value, index) => value === argv[index]) ||
    !isBuildkitePath(runner) ||
    !isBuildkitePath(toolBin) ||
    typeof repository !== "string" ||
    !/^[\w.-]+\/[\w.-]+$/u.test(repository) ||
    !fullCommit(head) ||
    !fullCommit(base) ||
    !(bundle instanceof ReadableStream) ||
    bundle.locked ||
    typeof imageDigest !== "string" ||
    !/^sha256:[a-f0-9]{64}$/u.test(imageDigest)
  ) {
    return blocked("invalid-input");
  }
  if (signal.aborted) {
    return blocked("canceled");
  }

  const id = randomUUID();
  let phase: Phase = "clone";
  const execute = async (): Promise<Result> => {
    const observed = await backend.clone(id, imageDigest, signal);
    signal.throwIfAborted();
    if (observed !== imageDigest) {
      return blocked("image-unavailable");
    }
    phase = "boot";
    await backend.boot(id, signal);
    signal.throwIfAborted();
    phase = "deliver";
    await backend.deliver(id, bundle, signal);
    signal.throwIfAborted();
    phase = "run";
    const relay = (bytes: Uint8Array) => {
      if (!signal.aborted && phase === "run") {
        stdout(bytes);
      }
    };
    const code = await backend.run(
      id,
      { base, head, repository },
      relay,
      signal
    );
    return Number.isInteger(code) && code >= 0 && code <= 255
      ? { code, status: "exited" }
      : blocked("run-failed");
  };

  // A stalled exec transport may never acknowledge abort. Destruction must be
  // independent of that transport, and must finish before reporting an exit.
  const stop = Promise.withResolvers<Result>();
  const cancel = () => {
    stop.resolve(blocked("canceled"));
  };
  signal.addEventListener("abort", cancel, { once: true });
  let result: Result;
  try {
    result = await Promise.race([execute(), stop.promise]);
  } catch {
    result = blocked(`${phase}-failed`);
  } finally {
    signal.removeEventListener("abort", cancel);
  }
  phase = "destroy";
  try {
    await backend.destroy(id);
  } catch {
    return blocked("destroy-failed");
  }
  return signal.aborted ? blocked("canceled") : result;
};

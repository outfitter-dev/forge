/* oxlint-disable eslint/no-bitwise -- POSIX permissions and open flags */
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import type { Stats } from "node:fs";
import { lstat, open, readFile, rm } from "node:fs/promises";
import path from "node:path";

import type {
  AdmissionAttempt,
  AdmissionControllerDependencies,
} from "./admission-controller-types.ts";
import { isLowerHexDigest } from "./evidence-validation-primitives.ts";
import { isRecord } from "./github-response.ts";
import { writePrivateFile } from "./write-private-file.ts";

export class AdmissionStoreError extends Error {
  readonly code: "invalid" | "busy" | "unavailable";

  constructor(code: AdmissionStoreError["code"]) {
    super(`admission journal ${code}`);
    this.name = "AdmissionStoreError";
    this.code = code;
  }
}

const fail = (code: AdmissionStoreError["code"]): never => {
  throw new AdmissionStoreError(code);
};

const privateEntry = (info: Stats, kind: "directory" | "file"): boolean =>
  (kind === "directory" ? info.isDirectory() : info.isFile()) &&
  info.uid === process.getuid?.() &&
  (info.mode & 0o077) === 0 &&
  (kind === "directory" || info.nlink === 1);

type AdmissionProgress = Pick<
  AdmissionAttempt,
  "candidateHead" | "mergeCommit" | "phase" | "queueEntryId"
>;

const validProgress = (
  value: Record<string, unknown>
): value is Record<string, unknown> & AdmissionProgress => {
  const unacknowledged = ["requesting", "uncertain", "unsent"].includes(
    String(value.phase)
  );
  return (
    [
      "requesting",
      "unsent",
      "acknowledged",
      "queued",
      "uncertain",
      "dropped",
      "landed",
    ].includes(String(value.phase)) &&
    (unacknowledged
      ? value.queueEntryId === null && value.candidateHead === null
      : typeof value.queueEntryId === "string" &&
        /^[^\s\p{Cc}]{1,512}$/u.test(value.queueEntryId)) &&
    (value.candidateHead === null ||
      isLowerHexDigest(value.candidateHead, 40)) &&
    (value.mergeCommit === null || isLowerHexDigest(value.mergeCommit, 40)) &&
    (value.phase === "landed") === (value.mergeCommit !== null) &&
    (value.phase !== "landed" || value.candidateHead === value.mergeCommit)
  );
};

const attempt = (
  value: unknown,
  repository: string,
  pullRequest: number
): AdmissionAttempt => {
  if (
    !isRecord(value) ||
    Object.keys(value).toSorted().join(",") !==
      "base,candidateHead,head,mergeCommit,phase,pullRequest,queueEntryId,repository,requestId,requestedAt,schemaVersion" ||
    value.schemaVersion !== 1 ||
    value.repository !== repository ||
    value.pullRequest !== pullRequest ||
    !isLowerHexDigest(value.head, 40) ||
    !isLowerHexDigest(value.base, 40) ||
    typeof value.requestId !== "string" ||
    !/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/u.test(
      value.requestId
    ) ||
    typeof value.requestedAt !== "string" ||
    !Number.isFinite(Date.parse(value.requestedAt)) ||
    new Date(value.requestedAt).toISOString() !== value.requestedAt ||
    !validProgress(value)
  ) {
    return fail("invalid");
  }
  return {
    base: value.base,
    candidateHead: value.candidateHead,
    head: value.head,
    mergeCommit: value.mergeCommit,
    phase: value.phase,
    pullRequest,
    queueEntryId: value.queueEntryId,
    repository,
    requestId: value.requestId,
    requestedAt: value.requestedAt,
    schemaVersion: 1,
  };
};

const read = async (
  file: string,
  repository: string,
  pullRequest: number
): Promise<AdmissionAttempt | null> => {
  let handle;
  try {
    handle = await open(
      file,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
    );
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return null;
    }
    return fail("unavailable");
  }
  try {
    const info = await handle.stat();
    if (!privateEntry(info, "file") || info.size > 4096) {
      return fail("invalid");
    }
    const bytes = await handle.readFile();
    return attempt(
      JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)),
      repository,
      pullRequest
    );
  } catch (error) {
    if (error instanceof AdmissionStoreError) {
      throw error;
    }
    return fail("invalid");
  } finally {
    await handle.close();
  }
};

/** Host custody outside proposed workspaces is required in addition to file modes. */
export const createFileAdmissionStore = (options: {
  directory: string;
  repository: string;
  pullRequest: number;
}): AdmissionControllerDependencies["withLock"] => {
  const { directory, repository, pullRequest } = options;
  if (
    !path.isAbsolute(directory) ||
    !/^[\w.-]+\/[\w.-]+$/u.test(repository) ||
    repository.split("/").some((part) => part === "." || part === "..") ||
    !Number.isSafeInteger(pullRequest) ||
    pullRequest < 1
  ) {
    return fail("invalid");
  }
  const root = path.resolve(directory);
  const stem = `${repository.toLowerCase().replace("/", "+")}+${pullRequest}`;
  const file = path.join(root, `${stem}.json`);
  const lock = path.join(root, `${stem}.lock`);
  return async (subject, run) => {
    if (subject !== `${repository}#${pullRequest}`) {
      return fail("invalid");
    }
    if (!privateEntry(await lstat(root), "directory")) {
      return fail("unavailable");
    }
    const holder = `${process.pid} ${randomUUID()}\n`;
    let handle;
    try {
      handle = await open(lock, "wx", 0o600);
    } catch (error) {
      return fail(
        error instanceof Error && "code" in error && error.code === "EEXIST"
          ? "busy"
          : "unavailable"
      );
    }
    try {
      await handle.writeFile(holder);
      await handle.sync();
      return await run({
        read: () => read(file, repository, pullRequest),
        write: async (next) => {
          const checked = attempt(next, repository, pullRequest);
          const previous = await read(file, repository, pullRequest);
          const replacingUnsent = previous?.phase === "unsent";
          if (
            (checked.phase === "unsent" && previous?.phase !== "requesting") ||
            (replacingUnsent &&
              (checked.phase !== "requesting" ||
                checked.requestId === previous.requestId)) ||
            (previous &&
              !replacingUnsent &&
              (["head", "base", "requestId", "requestedAt"].some(
                (key) =>
                  Reflect.get(previous, key) !== Reflect.get(checked, key)
              ) ||
                (previous.queueEntryId !== null &&
                  previous.queueEntryId !== checked.queueEntryId) ||
                (previous.candidateHead !== null &&
                  previous.candidateHead !== checked.candidateHead)))
          ) {
            fail("invalid");
          }
          await writePrivateFile(
            file,
            `${JSON.stringify(checked)}\n`,
            "remove-temporary",
            true
          );
          // A failed directory sync must stop admission even after publication.
          const directoryHandle = await open(root, "r");
          try {
            await directoryHandle.sync();
          } finally {
            await directoryHandle.close();
          }
        },
      });
    } finally {
      await handle.close();
      if ((await readFile(lock, "utf-8")) !== holder) {
        fail("unavailable");
      }
      await rm(lock);
    }
  };
};

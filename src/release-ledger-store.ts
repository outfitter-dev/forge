import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import type {
  AuthorizationClaimDecision,
  ConsumedReleaseAuthorization,
  ReleaseAuthorization,
} from "./release-authorization-types.ts";
import { validLedgerEntry } from "./release-authorization-validation.ts";
import {
  claimReleaseAuthorization,
  RELEASE_LEDGER_LIMIT,
} from "./release-authorization.ts";
import { writePrivateFile } from "./write-private-file.ts";

/**
 * Forge's record of every release authorization it has spent, kept in one file
 * so a claim and its record happen under one lock. The file is the complete
 * history: nothing is ever removed from it. See `docs/release-publisher.md`.
 */

const LEDGER = "release-ledger.json";
const LOCK = "release-ledger.lock";

export class ReleaseLedgerError extends Error {
  readonly code:
    | "request-invalid"
    | "ledger-invalid"
    | "ledger-unavailable"
    | "ledger-busy"
    | "ledger-full";

  constructor(code: ReleaseLedgerError["code"], message: string) {
    super(message);
    this.name = "ReleaseLedgerError";
    this.code = code;
  }
}

const refuse = (code: ReleaseLedgerError["code"], message: string): never => {
  throw new ReleaseLedgerError(code, message);
};

const errno = (error: unknown): string | null =>
  error instanceof Error && "code" in error && typeof error.code === "string"
    ? error.code
    : null;

const unavailable = (action: string, error: unknown): never =>
  refuse(
    "ledger-unavailable",
    `could not ${action}: ${errno(error) ?? "unknown failure"}`
  );

const files = (directory: string) => {
  if (!path.isAbsolute(directory)) {
    refuse("request-invalid", "directory: expected an absolute path");
  }
  const root = path.resolve(directory);
  return { ledger: path.join(root, LEDGER), lock: path.join(root, LOCK), root };
};

/** Whether the directory exists; a symlink or a non-directory is refused. */
const directoryExists = async (directory: string): Promise<boolean> => {
  try {
    const info = await lstat(directory);
    if (!info.isDirectory()) {
      refuse(
        "ledger-unavailable",
        "the state directory is a symlink or not a directory"
      );
    }
    return true;
  } catch (error) {
    if (error instanceof ReleaseLedgerError) {
      throw error;
    }
    return errno(error) === "ENOENT"
      ? false
      : unavailable("inspect the state directory", error);
  }
};

/** The state directory must be a real directory that only its owner can enter. */
const privateDirectory = async (directory: string): Promise<void> => {
  await directoryExists(directory);
  let info = { mode: 0, uid: -1 };
  try {
    info = await lstat(directory);
  } catch (error) {
    unavailable("inspect the state directory", error);
  }
  if (info.mode % 0o100 !== 0) {
    refuse(
      "ledger-unavailable",
      "the state directory is open to other users; make it 0700"
    );
  }
  if (process.getuid !== undefined && info.uid !== process.getuid()) {
    refuse("ledger-unavailable", "the state directory belongs to another user");
  }
};

/**
 * Removes the lock only while it still names this holder. Never throws. The
 * read and the removal are two steps, so a person who deletes a held lock by
 * hand can let this remove a newer holder's lock; only remove a lock after
 * checking nothing is running.
 */
const releaseLock = async (lock: string, holder: string): Promise<void> => {
  try {
    if ((await readFile(lock, "utf-8")) === holder) {
      await rm(lock, { force: true });
    }
  } catch {
    // A lock left behind fails later claims closed with `ledger-busy`.
  }
};

const storedText = async (file: string): Promise<string | null> => {
  const { O_NOFOLLOW, O_NONBLOCK, O_RDONLY } = constants;
  let handle;
  try {
    // Without following a symlink, and without blocking on a named pipe.
    // oxlint-disable-next-line no-bitwise -- open flags are a bit set
    const flags = O_RDONLY | O_NOFOLLOW | O_NONBLOCK;
    handle = await open(file, flags);
  } catch (error) {
    return errno(error) === "ENOENT"
      ? null
      : unavailable("read the ledger", error);
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) {
      return refuse("ledger-unavailable", "the ledger is not a regular file");
    }
    return new TextDecoder("utf-8", { fatal: true }).decode(
      await handle.readFile()
    );
  } catch (error) {
    if (error instanceof ReleaseLedgerError) {
      throw error;
    }
    return refuse("ledger-invalid", "the ledger is not UTF-8");
  } finally {
    await handle.close();
  }
};

const parseLedger = (text: string): ConsumedReleaseAuthorization[] => {
  let value: unknown = null;
  try {
    value = JSON.parse(text);
  } catch {
    refuse("ledger-invalid", "the ledger is not JSON");
  }
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).toSorted().join(",") !== "entries,schemaVersion" ||
    Reflect.get(value, "schemaVersion") !== 1
  ) {
    return refuse("ledger-invalid", "expected { schemaVersion: 1, entries }");
  }
  const entries: unknown = Reflect.get(value, "entries");
  if (!Array.isArray(entries)) {
    return refuse("ledger-invalid", "entries: expected an array");
  }
  const parsed: ConsumedReleaseAuthorization[] = [];
  const normalized = Array.from(entries, (entry: unknown) => entry);
  for (const [index, entry] of normalized.entries()) {
    if (validLedgerEntry(entry)) {
      parsed.push({ digest: entry.digest, releaseId: entry.releaseId });
    } else {
      refuse(
        "ledger-invalid",
        `entries[${index}]: expected { releaseId, digest }`
      );
    }
  }
  return parsed;
};

const current = async (
  ledger: string
): Promise<ConsumedReleaseAuthorization[]> => {
  const text = await storedText(ledger);
  return text === null ? [] : parseLedger(text);
};

/** Every authorization Forge has spent, oldest first. A missing ledger is empty. */
export const readReleaseLedger = async (
  directory: string
): Promise<ConsumedReleaseAuthorization[]> => {
  const located = files(directory);
  return (await directoryExists(located.root))
    ? await current(located.ledger)
    : [];
};

/**
 * Claims `authorization` against the stored ledger and, on `claim`, records it
 * before returning. The lock is a file created exclusively and held only for
 * the read, the pure claim and the write. A later claim of the same
 * authorization is refused as `replayed`; one racing for the lock fails with
 * `ledger-busy`. The lock names its holder and is removed only while it still
 * does. If it cannot be removed, the decision is still returned and the lock
 * stays behind, so later claims fail closed with `ledger-busy`.
 *
 * A `claim` returned here is the only permission to dispatch. If the process
 * stops after recording and before dispatching, the authorization is spent
 * and unused: issue a new one with a new release id rather than editing the
 * ledger.
 *
 * @throws {ReleaseLedgerError} With `ledger-busy` when the lock file exists.
 */
export const claimAndRecordReleaseAuthorization = async (
  directory: string,
  authorization: ReleaseAuthorization,
  now: string
): Promise<AuthorizationClaimDecision> => {
  const located = files(directory);
  try {
    await mkdir(located.root, { mode: 0o700, recursive: true });
  } catch (error) {
    unavailable("create the state directory", error);
  }
  await privateDirectory(located.root);
  const holder = `${process.pid} ${randomUUID()}\n`;
  try {
    await writeFile(located.lock, holder, { flag: "wx", mode: 0o600 });
  } catch (error) {
    return errno(error) === "EEXIST"
      ? refuse(
          "ledger-busy",
          `${LOCK} exists: another claim holds it, or one that stopped left it behind`
        )
      : unavailable("take the lock", error);
  }
  try {
    const entries = await current(located.ledger);
    const decision = claimReleaseAuthorization(authorization, entries, now);
    if (decision.decision === "claim") {
      if (entries.length >= RELEASE_LEDGER_LIMIT) {
        // One more entry would make the whole history unreadable.
        refuse(
          "ledger-full",
          `the ledger holds ${RELEASE_LEDGER_LIMIT} entries; start a new state directory`
        );
      }
      try {
        // Synced before returning: a claim must not vanish in a crash after dispatch.
        await writePrivateFile(
          located.ledger,
          `${JSON.stringify({ entries: [...entries, decision.entry], schemaVersion: 1 })}\n`,
          "remove-temporary",
          true
        );
      } catch (error) {
        unavailable("write the ledger", error);
      }
    }
    return decision;
  } finally {
    await releaseLock(located.lock, holder);
  }
};

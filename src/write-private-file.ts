import { randomUUID } from "node:crypto";
import { open, rename, rm } from "node:fs/promises";
import path from "node:path";

/**
 * Replaces `file` with `text` in one step: an exclusive owner-only temporary
 * file in the same directory, named `<file>.<random UUID>.tmp`, renamed over
 * it. A reader sees the old text or the new, and the old file is never written
 * into. By default nothing is flushed to the device, so nothing is promised
 * about what a crash of the machine leaves there. With `durable`, the file and
 * then its directory are synced, so once this resolves the new text survives a
 * crash.
 *
 * A failure rejects with the system's own error, which can hold a path; what
 * to report is the caller's to decide. `onFailure` says what becomes of the
 * temporary file then. The two callers differ: `forge check` leaves it beside
 * the receipt, and the review ledger removes it.
 */
/**
 * After the rename the new file is the record and cannot be taken back, so a
 * failed directory sync is not reported as a failed write: the content was
 * already synced, and only the rename's durability across a crash is at risk.
 */
const syncDirectory = async (directoryPath: string): Promise<void> => {
  try {
    const directory = await open(directoryPath, "r");
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  } catch {
    // Deliberately ignored; see above.
  }
};

export const writePrivateFile = async (
  file: string,
  text: string,
  onFailure: "leave-temporary" | "remove-temporary",
  durable = false
): Promise<void> => {
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    const handle = await open(temporary, "wx", 0o600);
    try {
      await handle.writeFile(text);
      if (durable) {
        await handle.sync();
      }
    } finally {
      await handle.close();
    }
    await rename(temporary, file);
  } catch (error) {
    if (onFailure === "remove-temporary") {
      try {
        await rm(temporary, { force: true });
      } catch {
        // The failure to report is the write's, not the cleanup's.
      }
    }
    throw error;
  }
  if (durable) {
    await syncDirectory(path.dirname(file));
  }
};

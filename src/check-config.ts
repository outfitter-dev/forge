import { createHash } from "node:crypto";
import { constants, open, readFile } from "node:fs/promises";

import { parseProjectConfig } from "./check-declaration.ts";
import type { ProjectConfig } from "./check-types.ts";

export {
  CheckSelectionError,
  MAX_DECLARED_CHECKS,
  parseProjectConfig,
  selectCheck,
} from "./check-declaration.ts";

export const digest = (value: string | Uint8Array): string =>
  createHash("sha256").update(value).digest("hex");

export const readRegularConfig = async (file: string): Promise<Buffer> => {
  const handle = await open(
    file,
    // oxlint-disable-next-line eslint/no-bitwise -- combine POSIX open(2) flags
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  );
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw new Error("Expected a regular project configuration file");
    }
    return await handle.readFile();
  } finally {
    await handle.close();
  }
};

export const readConfig = async (
  file: string,
  requireRegular = false
): Promise<{ config: ProjectConfig; identity: string }> => {
  const bytes = await (requireRegular
    ? readRegularConfig(file)
    : readFile(file));
  const value: unknown = JSON.parse(bytes.toString());
  return { config: parseProjectConfig(value), identity: digest(bytes) };
};

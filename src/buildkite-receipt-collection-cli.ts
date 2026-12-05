import { readFile } from "node:fs/promises";
import path from "node:path";

import {
  collectBuildkiteGateReceipt,
  parseBuildkiteGateReceiptInput,
} from "./collect-buildkite-gate-receipt.ts";

const run = async () => {
  const [file, ...extra] = Bun.argv.slice(2);
  if (!file || !path.isAbsolute(file) || extra.length > 0) {
    return 2;
  }
  const readToken = process.env.FORGE_BUILDKITE_READ_TOKEN;
  if (
    !readToken ||
    Object.keys(process.env).includes("BUN_CONFIG_VERBOSE_FETCH")
  ) {
    return 2;
  }
  try {
    const value: unknown = JSON.parse(await readFile(file, "utf-8"));
    const input = parseBuildkiteGateReceiptInput(value);
    if (!input) {
      return 2;
    }
    const result = await collectBuildkiteGateReceipt({
      ...input,
      readToken,
    });
    console.log(JSON.stringify(result));
    if (result.status === "ready") {
      return 0;
    }
    return result.reason === "input-invalid" ? 2 : 1;
  } catch {
    console.error("Forge could not collect the project receipt.");
    return 2;
  }
};

process.exitCode = await run();

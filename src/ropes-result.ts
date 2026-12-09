import { parseResult } from "@ropes/core";
import type { Result } from "@ropes/core";

/** Decode the installed Ropes protocol; this validates shape, not provenance. */
export const readRopesResult = (stdout: string): Result => {
  let input: unknown;
  try {
    input = JSON.parse(stdout);
  } catch {
    throw new Error("Ropes returned malformed JSON.");
  }

  const parsed = parseResult(input);
  if (!parsed.ok) {
    throw new Error(
      parsed.error.kind === "unknown-version"
        ? "Ropes returned an unsupported result schema version."
        : "Ropes returned an invalid check result."
    );
  }
  return parsed.value;
};

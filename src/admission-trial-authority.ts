import type { RehearsalReview } from "./admission-rehearsal-types.ts";
import { digest, readRegularConfig } from "./check-config.ts";
import { isRecord } from "./github-response.ts";

const parseReview = (
  value: Record<string, unknown>
): RehearsalReview | null => {
  const { head, base, reference, independent, complete, verdict } = value;
  if (
    typeof head !== "string" ||
    !/^[a-f0-9]{40}$/u.test(head) ||
    typeof base !== "string" ||
    !/^[a-f0-9]{40}$/u.test(base) ||
    typeof reference !== "string" ||
    !reference.trim() ||
    independent !== true ||
    complete !== true ||
    verdict !== "passed"
  ) {
    return null;
  }
  return { base, complete, head, independent, reference, verdict };
};

/** The digest is issued separately by the trusted operator. Removing the file pauses new work. */
export const readTrialReview = async (
  pullRequest: number,
  path: string | undefined,
  expectedDigest: string | undefined,
  now: number
): Promise<RehearsalReview | null> => {
  if (!path || !expectedDigest || !/^[a-f0-9]{64}$/u.test(expectedDigest)) {
    return null;
  }
  try {
    const bytes = await readRegularConfig(path);
    if (digest(bytes) !== expectedDigest) {
      return null;
    }
    const permit: unknown = JSON.parse(bytes.toString());
    if (
      !isRecord(permit) ||
      permit.schemaVersion !== 1 ||
      permit.repository !== "outfitter-dev/forge" ||
      permit.pullRequest !== pullRequest ||
      typeof permit.expiresAt !== "string" ||
      !(Date.parse(permit.expiresAt) > now) ||
      !isRecord(permit.review)
    ) {
      return null;
    }
    return parseReview(permit.review);
  } catch {
    return null;
  }
};

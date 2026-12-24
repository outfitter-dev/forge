import type { RehearsalReview } from "./admission-rehearsal-types.ts";
import type { StackAdmissionLayerTarget } from "./admission-stack-controller.ts";
import { digest, readRegularConfig } from "./check-config.ts";
import { isRecord } from "./github-response.ts";
import { utcInstant } from "./utc-instant.ts";

const SHA = /^[a-f0-9]{40}$/u;
const SHA256 = /^[a-f0-9]{64}$/u;
const FORGE_REPOSITORY = "outfitter-dev/forge";

export interface TrialStackLayer extends StackAdmissionLayerTarget {
  review: RehearsalReview | null;
}

export interface TrialStackManifest {
  schemaVersion: 1;
  repository: typeof FORGE_REPOSITORY;
  expiresAt: string;
  layers: TrialStackLayer[];
}

/** Only an explicit UTC instant counts, so expiry never follows the host time zone. */
const unexpired = (value: unknown, now: number): value is string => {
  const expires = typeof value === "string" ? utcInstant(value) : null;
  return expires !== null && expires > now;
};

const parseReview = (
  value: Record<string, unknown>
): RehearsalReview | null => {
  const { head, base, reference, independent, complete, verdict } = value;
  if (
    typeof head !== "string" ||
    !SHA.test(head) ||
    typeof base !== "string" ||
    !SHA.test(base) ||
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

const parseStackLayer = (
  value: unknown,
  previous: TrialStackLayer | undefined
): TrialStackLayer | null => {
  if (!isRecord(value)) {
    return null;
  }
  const { pullRequest, expectedHead, expectedBase, expectedBaseRef, review } =
    value;
  if (
    typeof pullRequest !== "number" ||
    !Number.isSafeInteger(pullRequest) ||
    pullRequest < 1 ||
    typeof expectedHead !== "string" ||
    !SHA.test(expectedHead) ||
    typeof expectedBase !== "string" ||
    !SHA.test(expectedBase) ||
    typeof expectedBaseRef !== "string" ||
    !expectedBaseRef.trim()
  ) {
    return null;
  }
  if (previous === undefined) {
    if (expectedBaseRef !== "main") {
      return null;
    }
  } else if (
    expectedBase !== previous.expectedHead ||
    expectedBaseRef === "main"
  ) {
    return null;
  }
  let parsedReview: RehearsalReview | null = null;
  if (review !== null) {
    if (!isRecord(review)) {
      return null;
    }
    parsedReview = parseReview(review);
    if (!parsedReview) {
      return null;
    }
  }
  return {
    expectedBase,
    expectedBaseRef,
    expectedHead,
    pullRequest,
    review: parsedReview,
  };
};

/** The digest is issued separately by the trusted operator. Removing the file pauses new work. */
export const readTrialReview = async (
  pullRequest: number,
  path: string | undefined,
  expectedDigest: string | undefined,
  now: number
): Promise<RehearsalReview | null> => {
  if (
    path === undefined ||
    path.length === 0 ||
    expectedDigest === undefined ||
    expectedDigest.length === 0 ||
    !SHA256.test(expectedDigest)
  ) {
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
      permit.repository !== FORGE_REPOSITORY ||
      permit.pullRequest !== pullRequest ||
      !unexpired(permit.expiresAt, now) ||
      !isRecord(permit.review)
    ) {
      return null;
    }
    return parseReview(permit.review);
  } catch {
    return null;
  }
};

/** Protected stack manifest bound by operator-pinned digest and UTC expiry. Removing it pauses all layers. */
export const readTrialStack = async (
  path: string | undefined,
  expectedDigest: string | undefined,
  now: number
): Promise<TrialStackManifest | null> => {
  if (
    path === undefined ||
    path.length === 0 ||
    expectedDigest === undefined ||
    expectedDigest.length === 0 ||
    !SHA256.test(expectedDigest)
  ) {
    return null;
  }
  try {
    const bytes = await readRegularConfig(path);
    if (digest(bytes) !== expectedDigest) {
      return null;
    }
    const manifest: unknown = JSON.parse(bytes.toString());
    if (
      !isRecord(manifest) ||
      manifest.schemaVersion !== 1 ||
      manifest.repository !== FORGE_REPOSITORY ||
      !unexpired(manifest.expiresAt, now) ||
      !Array.isArray(manifest.layers) ||
      manifest.layers.length === 0
    ) {
      return null;
    }
    const layers: TrialStackLayer[] = [];
    const seen = new Set<number>();
    for (const rawLayer of manifest.layers) {
      const parsed = parseStackLayer(rawLayer, layers.at(-1));
      if (!parsed || seen.has(parsed.pullRequest)) {
        return null;
      }
      seen.add(parsed.pullRequest);
      layers.push(parsed);
    }
    return {
      expiresAt: manifest.expiresAt,
      layers,
      repository: FORGE_REPOSITORY,
      schemaVersion: 1,
    };
  } catch {
    return null;
  }
};

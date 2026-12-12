import { createHash } from "node:crypto";

import type {
  ReleaseVersionInput,
  ReleaseVersionPolicy,
} from "./release-version-types.ts";

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null &&
  typeof value === "object" &&
  (Object.getPrototypeOf(value) === Object.prototype ||
    Object.getPrototypeOf(value) === null);
const only = (value: Record<string, unknown>, keys: string[]) =>
  Object.keys(value).every((key) => keys.includes(key));
// Deliberately finite channel vocabulary: lowercase words/hyphens, never a numeric/range-like npm tag.
const tag = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length <= 64 &&
  value !== "x" &&
  !/\s/u.test(value) &&
  /^[a-z]+(?:-[a-z]+)*$/u.test(value);
const validChannel = (
  value: unknown
): value is ReleaseVersionPolicy["prereleaseTags"][number] =>
  record(value) &&
  only(value, ["identifier", "tag"]) &&
  tag(value.identifier) &&
  tag(value.tag);
const validChannels = (
  channels: unknown,
  stableTag: string
): channels is ReleaseVersionPolicy["prereleaseTags"] => {
  if (!Array.isArray(channels) || channels.length > 100) {
    return false;
  }
  const identifiers = new Set<string>();
  for (const channel of channels) {
    if (
      !validChannel(channel) ||
      channel.tag === stableTag ||
      identifiers.has(channel.identifier)
    ) {
      return false;
    }
    identifiers.add(channel.identifier);
  }
  return true;
};
export const validVersionPolicy = (
  value: unknown
): value is ReleaseVersionPolicy =>
  record(value) &&
  only(value, ["stableTag", "prereleaseTags"]) &&
  tag(value.stableTag) &&
  validChannels(value.prereleaseTags, value.stableTag);

export const releaseVersionPolicyDigest = (policy: unknown): string | null => {
  if (!validVersionPolicy(policy)) {
    return null;
  }
  const serialized = JSON.stringify(policy, (_key, value: unknown) =>
    record(value)
      ? Object.fromEntries(
          Object.keys(value)
            .toSorted()
            .map((key) => [key, value[key]])
        )
      : value
  );
  return `sha256-${createHash("sha256").update(serialized).digest("hex")}`;
};

const boundedVersion = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 256;
export const validVersionInput = (
  value: unknown
): value is ReleaseVersionInput =>
  record(value) &&
  only(value, ["previousVersion", "version", "tag"]) &&
  boundedVersion(value.previousVersion) &&
  boundedVersion(value.version) &&
  tag(value.tag);

interface ParsedVersion {
  major: number;
  minor: number;
  patch: number;
  prerelease: string | null;
}

/** Strict syntax before Bun comparison: its parser intentionally accepts some noncanonical forms. */
export const parseReleaseVersion = (version: string): ParsedVersion | null => {
  if (/\s/u.test(version)) {
    return null;
  }
  const match =
    /^(?<major>0|[1-9][0-9]*)\.(?<minor>0|[1-9][0-9]*)\.(?<patch>0|[1-9][0-9]*)(?:-(?<pre>[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+(?<build>[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/u.exec(
      version
    )?.groups;
  if (!match) {
    return null;
  }
  const major = Number(match.major);
  const minor = Number(match.minor);
  const patch = Number(match.patch);
  const prerelease = match.pre ?? null;
  if (
    ![major, minor, patch].every(Number.isSafeInteger) ||
    prerelease
      ?.split(".")
      .some(
        (part) =>
          /^[0-9]+$/u.test(part) &&
          ((part.length > 1 && part.startsWith("0")) ||
            !Number.isSafeInteger(Number(part)))
      ) === true
  ) {
    return null;
  }
  return { major, minor, patch, prerelease };
};

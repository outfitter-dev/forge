import { fullCommit } from "./buildkite-job.ts";
import { digest } from "./check-config.ts";
import type { CheckPlanProfile, CheckPlanSubject } from "./check-plan-types.ts";
import type { CheckRequirements } from "./check-types.ts";
import { TOOLCHAIN_NAMES } from "./check-types.ts";
import { isRecord } from "./github-response.ts";

const exact = (value: Record<string, unknown>, fields: string[]): boolean =>
  Object.keys(value).length === fields.length &&
  fields.every((field) => Object.hasOwn(value, field));
const name = (value: unknown): value is string =>
  typeof value === "string" && /^[\w./-]{1,200}$/u.test(value);
const hash = (value: unknown): value is string =>
  typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);

const validRequirements = (value: unknown): value is CheckRequirements =>
  isRecord(value) &&
  exact(value, ["os", "arch", "toolchains"]) &&
  (value.os === "linux" || value.os === "darwin") &&
  (value.arch === "x64" || value.arch === "arm64") &&
  Array.isArray(value.toolchains) &&
  value.toolchains.length <= TOOLCHAIN_NAMES.length &&
  value.toolchains.every((entry) =>
    TOOLCHAIN_NAMES.some((allowed) => entry === allowed)
  ) &&
  new Set(value.toolchains).size === value.toolchains.length;

const validRoute = (
  route: unknown
): route is CheckPlanProfile["routes"][number] =>
  isRecord(route) &&
  exact(route, [
    "id",
    "capabilities",
    "toolchainPins",
    "provenanceIdentity",
    "isolationDigest",
    "provenanceDigest",
  ]) &&
  name(route.id) &&
  validRequirements(route.capabilities) &&
  isRecord(route.toolchainPins) &&
  exact(route.toolchainPins, ["bun"]) &&
  typeof route.toolchainPins.bun === "string" &&
  /^\d+\.\d+\.\d+$/u.test(route.toolchainPins.bun) &&
  typeof route.provenanceIdentity === "string" &&
  /^[\w./:-]{1,200}$/u.test(route.provenanceIdentity) &&
  hash(route.isolationDigest) &&
  hash(route.provenanceDigest);

const uniqueRouteIds = (routes: unknown[]): boolean => {
  const ids = routes.map((route) => (isRecord(route) ? route.id : null));
  return new Set(ids).size === routes.length;
};

export const assertPlanSubject = (value: CheckPlanSubject): void => {
  if (
    !isRecord(value) ||
    !exact(value, ["repository", "head", "base", "kind"]) ||
    typeof value.repository !== "string" ||
    !/^[\w.-]+\/[\w.-]+$/u.test(value.repository) ||
    !fullCommit(value.head) ||
    !fullCommit(value.base) ||
    (value.kind !== "pull-request" && value.kind !== "merge-candidate")
  ) {
    throw new Error("Invalid admitted check subject");
  }
};

/** Shape validation supplies no authentication of the policy's producer. */
export const parseCheckPlanProfile = (value: unknown): CheckPlanProfile => {
  if (
    !isRecord(value) ||
    !exact(value, [
      "schemaVersion",
      "repository",
      "revision",
      "requiredChecks",
      "legacyRequirements",
      "routes",
    ]) ||
    value.schemaVersion !== 1 ||
    typeof value.repository !== "string" ||
    !/^[\w.-]+\/[\w.-]+$/u.test(value.repository) ||
    !fullCommit(value.revision) ||
    !Array.isArray(value.requiredChecks) ||
    value.requiredChecks.length === 0 ||
    value.requiredChecks.length > 100 ||
    !value.requiredChecks.every(name) ||
    new Set(value.requiredChecks).size !== value.requiredChecks.length ||
    !validRequirements(value.legacyRequirements) ||
    !Array.isArray(value.routes) ||
    value.routes.length > 100 ||
    !value.routes.every(validRoute) ||
    !uniqueRouteIds(value.routes)
  ) {
    throw new Error("Invalid trusted check profile");
  }
  return structuredClone({
    legacyRequirements: value.legacyRequirements,
    repository: value.repository,
    requiredChecks: value.requiredChecks,
    revision: value.revision,
    routes: value.routes,
    schemaVersion: 1,
  });
};

/** Stable ordering makes object key insertion irrelevant to plan identities. */
export const planDigest = (value: unknown): string => {
  const canonical = (entry: unknown): unknown => {
    if (Array.isArray(entry)) {
      return entry.map(canonical);
    }
    if (isRecord(entry)) {
      return Object.fromEntries(
        Object.keys(entry)
          .toSorted()
          .map((key) => [key, canonical(entry[key])])
      );
    }
    return entry;
  };
  return digest(JSON.stringify(canonical(value)));
};

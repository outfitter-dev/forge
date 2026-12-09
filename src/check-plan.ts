import { digest, parseProjectConfig } from "./check-config.ts";
import {
  assertPlanSubject,
  parseCheckPlanProfile,
  planDigest,
} from "./check-plan-profile.ts";
import type {
  CheckPlanResult,
  CheckPlanSubject,
  PlannedCheck,
  VerifiedCheckPlanApproval,
} from "./check-plan-types.ts";
import type { CheckRequirements, ProjectConfig } from "./check-types.ts";

const checks = (config: ProjectConfig, legacy: CheckRequirements) =>
  config.schemaVersion === 1
    ? [{ ...config.check, requires: legacy }]
    : config.checks;

const freeze = <T>(value: T): T => {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) {
      freeze(child);
    }
    Object.freeze(value);
  }
  return value;
};

export interface FreezeCheckPlanInput {
  subject: CheckPlanSubject;
  /** Exact forge.json bytes collected from the admitted base by trusted code. */
  trustedConfig: string;
  proposedConfig: string;
  /** Authenticated adoption policy collected independently of proposed code. */
  profile: unknown;
  approval?: VerifiedCheckPlanApproval;
}

/**
 * Freezes trusted expectations. The caller authenticates admission, base bytes,
 * policy provenance and any owner approval before invoking this pure boundary.
 */
export const freezeCheckPlan = (
  input: FreezeCheckPlanInput
): CheckPlanResult => {
  assertPlanSubject(input.subject);
  const subject = structuredClone(input.subject);
  const profile = parseCheckPlanProfile(input.profile);
  const trusted = parseProjectConfig(JSON.parse(input.trustedConfig));
  const proposed = parseProjectConfig(JSON.parse(input.proposedConfig));
  if (
    [profile.repository, trusted.repository, proposed.repository].some(
      (repository) => repository !== subject.repository
    )
  ) {
    throw new Error("Check plan repository differs from trusted admission");
  }
  const policyDigest = planDigest(profile);
  const trustedConfigDigest = digest(input.trustedConfig);
  const proposedConfigDigest = digest(input.proposedConfig);
  const { approval } = input;
  if (
    approval !== undefined &&
    (Object.keys(approval).length !== 6 ||
      approval.repository !== subject.repository ||
      approval.head !== subject.head ||
      approval.base !== subject.base ||
      approval.kind !== subject.kind ||
      approval.proposedConfigDigest !== proposedConfigDigest ||
      approval.policyDigest !== policyDigest)
  ) {
    throw new Error(
      "Configuration approval does not match admitted check plan"
    );
  }
  const trustedChecks = checks(trusted, profile.legacyRequirements);
  const proposedChecks = checks(proposed, profile.legacyRequirements);
  const required = profile.requiredChecks.toSorted();
  const changedChecks = required.filter((id) => {
    const before = trustedChecks.find((check) => check.id === id);
    const after = proposedChecks.find((check) => check.id === id);
    return (
      before === undefined ||
      after === undefined ||
      planDigest(before) !== planDigest(after)
    );
  });
  const selected = approval === undefined ? trustedChecks : proposedChecks;
  const configDigest =
    approval === undefined ? trustedConfigDigest : proposedConfigDigest;
  const planned: PlannedCheck[] = required.map((id) => {
    const check = selected.find((entry) => entry.id === id);
    if (check === undefined) {
      throw new Error("Trusted required check has no definition");
    }
    const routes = profile.routes
      .filter(
        (route) =>
          route.capabilities.os === check.requires.os &&
          route.capabilities.arch === check.requires.arch &&
          check.requires.toolchains.every((toolchain) =>
            route.capabilities.toolchains.includes(toolchain)
          )
      )
      .map((route) => ({
        id: route.id,
        isolationDigest: route.isolationDigest,
        provenanceDigest: route.provenanceDigest,
        provenanceIdentity: route.provenanceIdentity,
        toolchainPins: route.toolchainPins,
        toolchainProfileDigest: planDigest(route.toolchainPins),
      }));
    return {
      command: [...check.command],
      commandDigest: digest(JSON.stringify(check.command)),
      id,
      requirements: structuredClone(check.requires),
      requirementsDigest: planDigest(check.requires),
      routes,
    };
  });
  const unavailableChecks = planned
    .filter((check) => check.routes.length === 0)
    .map((check) => check.id);
  const body = {
    ...subject,
    checks: planned,
    configDigest,
    policyDigest,
    policyRevision: profile.revision,
    proposedConfigDigest,
    schemaVersion: 1 as const,
    trustedConfigDigest,
  };
  let status: CheckPlanResult["status"] =
    unavailableChecks.length > 0 ? "unavailable" : "ready";
  if (changedChecks.length > 0 && approval === undefined) {
    status = "policy-change-needed";
  }
  return freeze({
    changedChecks,
    plan: { ...body, identity: planDigest(body) },
    status,
    unavailableChecks,
  });
};

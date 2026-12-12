import {
  REQUIRED_VERIFICATION_LANES,
  VERIFICATION_TIERS,
} from "./evidence-types.ts";
import type { AdversarialCheckMetadata } from "./evidence-types.ts";
import {
  array,
  choice,
  count,
  digest,
  invalid,
  object,
  provenance,
  subject,
  text,
} from "./evidence-validation-primitives.ts";

const CHECK_STATES = [
  "passed",
  "pending",
  "failed",
  "canceled",
  "skipped",
  "incomplete",
  "unknown",
] as const;

const percentage = (value: unknown, path: string): void => {
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    value < 0 ||
    value > 100
  ) {
    invalid(path, "expected a finite number between 0 and 100");
  }
};

export const validateSandboxContext = (value: unknown, path: string): void => {
  const result = object(value, path, [
    "mode",
    "scrubbedEnv",
    "isolatedTempRoot",
    "envKeysDigest",
  ]);
  choice(result.mode, `${path}.mode`, ["hermetic", "inherited"]);
  choice(result.scrubbedEnv, `${path}.scrubbedEnv`, [true, false]);
  choice(result.isolatedTempRoot, `${path}.isolatedTempRoot`, [true, false]);
  if (result.envKeysDigest !== null) {
    digest(result.envKeysDigest, `${path}.envKeysDigest`, 64);
  }
  if (result.mode === "hermetic") {
    if (
      !result.scrubbedEnv ||
      !result.isolatedTempRoot ||
      result.envKeysDigest === null
    ) {
      invalid(
        path,
        "hermetic sandbox requires scrubbedEnv, isolatedTempRoot, and envKeysDigest"
      );
    }
  } else if (
    result.scrubbedEnv ||
    result.isolatedTempRoot ||
    result.envKeysDigest !== null
  ) {
    invalid(
      path,
      "inherited sandbox cannot claim scrubbedEnv, isolatedTempRoot, or envKeysDigest"
    );
  }
};

export const validateAdversarialMetadata: (
  value: unknown,
  path: string
) => asserts value is AdversarialCheckMetadata = (value, path) => {
  const result = object(value, path, [
    "seed",
    "runs",
    "mutationScore",
    "mutantsKilled",
    "mutantsTotal",
  ]);
  if (Object.hasOwn(result, "seed")) {
    text(result.seed, `${path}.seed`);
  }
  if (Object.hasOwn(result, "runs")) {
    count(result.runs, `${path}.runs`);
  }
  if (Object.hasOwn(result, "mutationScore")) {
    percentage(result.mutationScore, `${path}.mutationScore`);
  }
  const hasKilled = Object.hasOwn(result, "mutantsKilled");
  const hasTotal = Object.hasOwn(result, "mutantsTotal");
  if (hasKilled !== hasTotal) {
    invalid(path, "mutantsKilled and mutantsTotal must be supplied together");
  }
  if (hasKilled) {
    count(result.mutantsKilled, `${path}.mutantsKilled`);
  }
  if (hasTotal) {
    count(result.mutantsTotal, `${path}.mutantsTotal`);
  }
  if (
    typeof result.mutantsKilled === "number" &&
    typeof result.mutantsTotal === "number"
  ) {
    if (result.mutantsKilled > result.mutantsTotal) {
      invalid(
        `${path}.mutantsKilled`,
        "mutantsKilled cannot exceed mutantsTotal"
      );
    }
    if (typeof result.mutationScore === "number") {
      if (result.mutantsTotal === 0) {
        if (result.mutationScore !== 0) {
          invalid(
            `${path}.mutationScore`,
            "mutationScore must be 0 when mutantsTotal is 0"
          );
        }
      } else {
        const expected = (result.mutantsKilled / result.mutantsTotal) * 100;
        if (Math.abs(result.mutationScore - expected) > 1) {
          invalid(
            `${path}.mutationScore`,
            "mutationScore is inconsistent with mutantsKilled and mutantsTotal"
          );
        }
      }
    }
  }
};

export const validateVerificationTierPolicy = (
  value: unknown,
  path: string
): void => {
  const result = object(value, path, ["checks"]);
  const rules = array(result.checks, `${path}.checks`);
  if (rules.length === 0) {
    invalid(`${path}.checks`, "at least one tiered check rule is required");
  }
  const seenIds = new Set<string>();
  for (const [index, item] of rules.entries()) {
    const location = `${path}.checks[${index}]`;
    const rule = object(item, location, [
      "id",
      "tier",
      "requiredOn",
      "minRuns",
      "minMutationScore",
      "requireSeed",
      "requireHermetic",
    ]);
    const id = text(rule.id, `${location}.id`);
    if (seenIds.has(id)) {
      invalid(`${location}.id`, "duplicate tiered check rule id");
    }
    seenIds.add(id);
    choice(rule.tier, `${location}.tier`, VERIFICATION_TIERS);
    const lanes = array(rule.requiredOn, `${location}.requiredOn`);
    const seenLanes = new Set<unknown>();
    for (const [laneIndex, lane] of lanes.entries()) {
      const lanePath = `${location}.requiredOn[${laneIndex}]`;
      choice(lane, lanePath, REQUIRED_VERIFICATION_LANES);
      if (seenLanes.has(lane)) {
        invalid(lanePath, "duplicate verification lane");
      }
      seenLanes.add(lane);
    }
    if (Object.hasOwn(rule, "minRuns")) {
      count(rule.minRuns, `${location}.minRuns`);
      if (rule.minRuns === 0) {
        invalid(`${location}.minRuns`, "expected a positive safe integer");
      }
    }
    if (Object.hasOwn(rule, "minMutationScore")) {
      percentage(rule.minMutationScore, `${location}.minMutationScore`);
    }
    if (Object.hasOwn(rule, "requireSeed")) {
      choice(rule.requireSeed, `${location}.requireSeed`, [true, false]);
    }
    if (Object.hasOwn(rule, "requireHermetic")) {
      choice(rule.requireHermetic, `${location}.requireHermetic`, [
        true,
        false,
      ]);
    }
  }
};

export const validateTieredChecks = (value: unknown, path: string): void => {
  for (const [index, item] of array(value, path).entries()) {
    const location = `${path}[${index}]`;
    const check = object(item, location, [
      "id",
      "tier",
      "subject",
      "provenance",
      "state",
      "durationMs",
      "sandbox",
      "adversarial",
    ]);
    text(check.id, `${location}.id`);
    choice(check.tier, `${location}.tier`, VERIFICATION_TIERS);
    subject(check.subject, `${location}.subject`);
    provenance(check.provenance, `${location}.provenance`);
    choice(check.state, `${location}.state`, CHECK_STATES);
    if (Object.hasOwn(check, "durationMs")) {
      count(check.durationMs, `${location}.durationMs`);
    }
    if (Object.hasOwn(check, "sandbox")) {
      validateSandboxContext(check.sandbox, `${location}.sandbox`);
    }
    if (Object.hasOwn(check, "adversarial")) {
      validateAdversarialMetadata(check.adversarial, `${location}.adversarial`);
    }
  }
};

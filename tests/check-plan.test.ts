import { expect, test } from "bun:test";

import { digest } from "../src/check-config.ts";
import { planDigest } from "../src/check-plan-profile.ts";
import type { CheckPlanProfile } from "../src/check-plan-types.ts";
import { freezeCheckPlan } from "../src/check-plan.ts";
import type { FreezeCheckPlanInput } from "../src/check-plan.ts";
import type { ProjectConfigV2 } from "../src/check-types.ts";

const first = <T>(values: readonly T[]): T => {
  const [value] = values;
  if (value === undefined) {
    throw new Error("Missing fixture");
  }
  return value;
};

const requirements = { arch: "x64", os: "linux", toolchains: ["bun"] } as const;
const declaration = (): ProjectConfigV2 => ({
  checks: ["typecheck", "test"].map((id) => ({
    command: ["bun", "run", id],
    id,
    requires: { ...requirements, toolchains: ["bun"] },
  })),
  repository: "outfitter-dev/forge",
  schemaVersion: 2,
});
const profile = (): CheckPlanProfile => ({
  legacyRequirements: { ...requirements, toolchains: ["bun"] },
  repository: "outfitter-dev/forge",
  requiredChecks: ["typecheck", "test"],
  revision: "a".repeat(40),
  routes: [
    {
      capabilities: { ...requirements, toolchains: ["bun"] },
      id: "linux-primary",
      isolationDigest: "b".repeat(64),
      provenanceDigest: "c".repeat(64),
      provenanceIdentity: "buildkite/forge-check",
      toolchainPins: { bun: "1.4.4" },
    },
  ],
  schemaVersion: 1,
});
const input = (): FreezeCheckPlanInput => ({
  profile: profile(),
  proposedConfig: JSON.stringify(declaration()),
  subject: {
    base: "e".repeat(40),
    head: "d".repeat(40),
    kind: "pull-request",
    repository: "outfitter-dev/forge",
  },
  trustedConfig: JSON.stringify(declaration()),
});

test("two Linux checks freeze their commands, requirements, trusted routes and exact subject", () => {
  const value = input();
  const result = freezeCheckPlan(value);
  expect(result.status).toBe("ready");
  expect(result.plan.checks.map((check) => check.id)).toEqual([
    "test",
    "typecheck",
  ]);
  expect(result.plan).toMatchObject(value.subject);
  expect(result.plan.configDigest).toBe(digest(value.trustedConfig));
  expect(result.plan.checks[0]?.routes[0]).toMatchObject({
    id: "linux-primary",
    toolchainPins: { bun: "1.4.4" },
    toolchainProfileDigest: planDigest({ bun: "1.4.4" }),
  });
  expect(Object.isFrozen(result.plan.checks[0]?.command)).toBe(true);
  const configuredProfile = value.profile;
  if (
    typeof configuredProfile !== "object" ||
    configuredProfile === null ||
    !("routes" in configuredProfile) ||
    !Array.isArray(configuredProfile.routes)
  ) {
    throw new Error("Missing fixture routes");
  }
  const configuredRoute: unknown = configuredProfile.routes[0];
  if (
    typeof configuredRoute !== "object" ||
    configuredRoute === null ||
    !("toolchainPins" in configuredRoute) ||
    typeof configuredRoute.toolchainPins !== "object" ||
    configuredRoute.toolchainPins === null
  ) {
    throw new Error("Missing fixture toolchain pins");
  }
  const { toolchainPins } = configuredRoute;
  Reflect.set(toolchainPins, "bun", "9.0.0");
  expect(result.plan.checks[0]?.routes[0]?.toolchainPins.bun).toBe("1.4.4");
});

test.each(["delete", "command", "capability", "rename"])(
  "proposal cannot weaken its required %s definition",
  (change) => {
    const value = input();
    const proposed = declaration();
    if (change === "delete") {
      proposed.checks.pop();
    }
    if (change === "command") {
      first(proposed.checks).command = ["true"];
    }
    if (change === "capability") {
      first(proposed.checks).requires.arch = "arm64";
    }
    if (change === "rename") {
      first(proposed.checks).id = "optional";
    }
    value.proposedConfig = JSON.stringify(proposed);
    const result = freezeCheckPlan(value);
    expect(result.status).toBe("policy-change-needed");
    expect(result.changedChecks.length).toBe(1);
    expect(result.plan.checks.map((check) => check.command)).toEqual([
      ["bun", "run", "test"],
      ["bun", "run", "typecheck"],
    ]);
    expect(result.plan.configDigest).toBe(digest(value.trustedConfig));
  }
);

test("new proposed checks do not silently expand or replace the trusted required set", () => {
  const value = input();
  const proposed = declaration();
  proposed.checks.push({ ...first(proposed.checks), id: "shadow" });
  value.proposedConfig = JSON.stringify(proposed);
  const result = freezeCheckPlan(value);
  expect(result.status).toBe("ready");
  expect(result.plan.checks.map((check) => check.id)).toEqual([
    "test",
    "typecheck",
  ]);
  expect(result.plan.proposedConfigDigest).not.toBe(result.plan.configDigest);
});

test("separately authenticated exact-bound approval permits replacement commands", () => {
  const value = input();
  const proposed = declaration();
  first(proposed.checks).command = ["bun", "check", "--no-script"];
  value.proposedConfig = JSON.stringify(proposed);
  value.approval = {
    ...value.subject,
    policyDigest: planDigest(value.profile),
    proposedConfigDigest: digest(value.proposedConfig),
  };
  const result = freezeCheckPlan(value);
  expect(result.status).toBe("ready");
  expect(result.plan.checks[1]?.command).toEqual([
    "bun",
    "check",
    "--no-script",
  ]);
  expect(result.plan.configDigest).toBe(digest(value.proposedConfig));
});

test.each([
  "head",
  "base",
  "repository",
  "kind",
  "proposedConfigDigest",
  "policyDigest",
] as const)(
  "configuration approval cannot cross a changed %s binding",
  (field) => {
    const value = input();
    value.approval = {
      ...value.subject,
      policyDigest: planDigest(value.profile),
      proposedConfigDigest: digest(value.proposedConfig),
    };
    const changed = { ...value.approval, [field]: "changed" };
    value.approval = changed;
    expect(() => freezeCheckPlan(value)).toThrow("approval does not match");
  }
);

test.each(["head", "base", "kind"] as const)(
  "plan identity changes with admitted %s",
  (field) => {
    const original = input();
    const second = input();
    if (field === "kind") {
      second.subject.kind = "merge-candidate";
    } else {
      second.subject[field] = "f".repeat(40);
    }
    expect(freezeCheckPlan(original).plan.identity).not.toBe(
      freezeCheckPlan(second).plan.identity
    );
  }
);

test("missing native architecture or an empty route catalog is explicitly unavailable", () => {
  const value = input();
  const policy = profile();
  first(policy.routes).capabilities.arch = "arm64";
  value.profile = policy;
  expect(freezeCheckPlan(value)).toMatchObject({
    status: "unavailable",
    unavailableChecks: ["test", "typecheck"],
  });
  policy.routes = [];
  expect(freezeCheckPlan(value).status).toBe("unavailable");
});

test("legacy v1 keeps its command under explicit adopted requirements", () => {
  const value = input();
  value.trustedConfig = JSON.stringify({
    check: { command: ["bun", "run", "check"], id: "check" },
    repository: value.subject.repository,
    schemaVersion: 1,
  });
  value.proposedConfig = value.trustedConfig;
  const policy = profile();
  policy.requiredChecks = ["check"];
  value.profile = policy;
  const result = freezeCheckPlan(value);
  expect(result.status).toBe("ready");
  expect(result.plan.checks[0]).toMatchObject({
    command: ["bun", "run", "check"],
    id: "check",
    requirements,
  });
});

test.each(["queue", "credentials", "fallback", "url"])(
  "product %s selectors are rejected at the declaration boundary",
  (field) => {
    const value = input();
    value.proposedConfig = JSON.stringify({
      ...declaration(),
      [field]: "privileged",
    });
    expect(() => freezeCheckPlan(value)).toThrow();
  }
);

test.each(["duplicate", "toolchain", "pin", "extra", "revision"])(
  "malformed trusted profile %s is rejected",
  (change) => {
    const value = input();
    const policy = profile();
    if (change === "duplicate") {
      policy.requiredChecks.push("test");
    }
    if (change === "toolchain") {
      Reflect.set(policy.legacyRequirements, "toolchains", ["shell"]);
    }
    if (change === "pin") {
      first(policy.routes).toolchainPins.bun = "latest";
    }
    if (change === "revision") {
      policy.revision = "main";
    }
    value.profile = change === "extra" ? { ...policy, secret: "none" } : policy;
    expect(() => freezeCheckPlan(value)).toThrow(
      "Invalid trusted check profile"
    );
  }
);

test("required missing trusted definition and cross-repository admission fail", () => {
  const value = input();
  const policy = profile();
  policy.requiredChecks.push("absent");
  value.profile = policy;
  expect(() => freezeCheckPlan(value)).toThrow("no definition");
  value.profile = profile();
  value.subject.repository = "someone/else";
  expect(() => freezeCheckPlan(value)).toThrow("repository differs");
});

test("trusted route order is retained while pin and policy changes rebind the plan", () => {
  const value = input();
  const original = freezeCheckPlan(value).plan;
  const policy = profile();
  policy.routes.push({ ...first(policy.routes), id: "linux-fallback" });
  value.profile = policy;
  const withFallback = freezeCheckPlan(value).plan;
  expect(first(withFallback.checks).routes.map((route) => route.id)).toEqual([
    "linux-primary",
    "linux-fallback",
  ]);
  expect(withFallback.identity).not.toBe(original.identity);
  first(policy.routes).toolchainPins.bun = "1.4.5";
  expect(freezeCheckPlan(value).plan.identity).not.toBe(withFallback.identity);
  policy.revision = "f".repeat(40);
  expect(freezeCheckPlan(value).plan.policyRevision).toBe(policy.revision);
});

test("canonical profile identity is independent of object key insertion order", () => {
  const policy = profile();
  expect(planDigest(policy)).toBe(
    planDigest(Object.fromEntries(Object.entries(policy).toReversed()))
  );
});

test.each(["head", "base", "kind", "repository"] as const)(
  "invalid admitted %s cannot produce a plan",
  (field) => {
    const value = input();
    Object.assign(value.subject, { [field]: "untrusted" });
    expect(() => freezeCheckPlan(value)).toThrow(
      "Invalid admitted check subject"
    );
  }
);

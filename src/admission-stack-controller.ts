import type {
  AdmissionControllerDependencies,
  AdmissionControllerPolicy,
  AdmissionControllerResult,
} from "./admission-controller-types.ts";
import {
  isObservationFresh,
  namesSingleSubject,
  runAdmissionController,
} from "./admission-controller.ts";
import type {
  AdmissionRehearsalInput,
  AdmissionRehearsalPolicy,
} from "./admission-rehearsal-types.ts";
import { rehearseAdmission } from "./admission-rehearsal.ts";

const SHA = /^[a-f0-9]{40}$/u;

const hasAdmissionText = (value: string | null | undefined): value is string =>
  typeof value === "string" && value.length > 0;

export interface StackAdmissionLayerTarget {
  pullRequest: number;
  expectedHead: string;
  expectedBase: string;
  expectedBaseRef: string;
}

export interface StackAdmissionControllerPolicy extends AdmissionRehearsalPolicy {
  layers: StackAdmissionLayerTarget[];
  maxObservationAgeMs: number;
}

export interface StackAdmissionLayerDependencies {
  control?: AdmissionControllerDependencies["control"];
  observe: AdmissionControllerDependencies["observe"];
  readQueue: AdmissionControllerDependencies["readQueue"];
  enqueue: AdmissionControllerDependencies["enqueue"];
  withLock: AdmissionControllerDependencies["withLock"];
}

export interface StackAdmissionControllerDependencies {
  now: () => number;
  control: AdmissionControllerDependencies["control"];
  forLayer: (
    layer: StackAdmissionLayerTarget,
    index: number
  ) => StackAdmissionLayerDependencies;
}

export type StackAdmissionLayerDisposition =
  | AdmissionControllerResult["disposition"]
  | "waiting-lower"
  | "rebase-required";

export interface StackAdmissionLayerResult {
  pullRequest: number;
  expectedHead: string;
  expectedBase: string;
  expectedBaseRef: string;
  disposition: StackAdmissionLayerDisposition;
  reasons: string[];
  requestId: string | null;
  mergeCommit: string | null;
  landingConfirmed: boolean;
}

export interface StackAdmissionControllerResult {
  disposition: AdmissionControllerResult["disposition"];
  reasons: string[];
  activePullRequest: number | null;
  requestId: string | null;
  mergeCommit: string | null;
  landingConfirmed: boolean;
  layers: StackAdmissionLayerResult[];
}

interface ObservedLayerHead {
  head: string;
  headRef: string;
}

const unique = (reasons: string[]): string[] => [...new Set(reasons)];

const EMPTY_OUTCOME: Pick<
  AdmissionControllerResult,
  "landingConfirmed" | "mergeCommit" | "requestId"
> = {
  landingConfirmed: false,
  mergeCommit: null,
  requestId: null,
};

const layerResult = (
  target: StackAdmissionLayerTarget,
  disposition: StackAdmissionLayerDisposition,
  reasons: string[],
  outcome: Pick<
    AdmissionControllerResult,
    "landingConfirmed" | "mergeCommit" | "requestId"
  > = EMPTY_OUTCOME
): StackAdmissionLayerResult => ({
  disposition,
  expectedBase: target.expectedBase,
  expectedBaseRef: target.expectedBaseRef,
  expectedHead: target.expectedHead,
  landingConfirmed: outcome.landingConfirmed,
  mergeCommit: outcome.mergeCommit,
  pullRequest: target.pullRequest,
  reasons: unique(reasons),
  requestId: outcome.requestId,
});

const validLayerTarget = (target: StackAdmissionLayerTarget): boolean =>
  Number.isSafeInteger(target.pullRequest) &&
  target.pullRequest > 0 &&
  SHA.test(target.expectedHead) &&
  SHA.test(target.expectedBase) &&
  typeof target.expectedBaseRef === "string" &&
  target.expectedBaseRef.trim().length > 0;

const validStackPolicy = (policy: StackAdmissionControllerPolicy): boolean => {
  if (
    !Array.isArray(policy.layers) ||
    policy.layers.length === 0 ||
    !Number.isFinite(policy.maxObservationAgeMs) ||
    policy.maxObservationAgeMs <= 0
  ) {
    return false;
  }
  const seen = new Set<number>();
  for (let index = 0; index < policy.layers.length; index += 1) {
    const current = policy.layers[index];
    if (
      !current ||
      !validLayerTarget(current) ||
      seen.has(current.pullRequest)
    ) {
      return false;
    }
    seen.add(current.pullRequest);
    if (index === 0) {
      if (current.expectedBaseRef !== policy.trunk) {
        return false;
      }
      continue;
    }
    const previous = policy.layers[index - 1];
    if (
      !previous ||
      current.expectedBase !== previous.expectedHead ||
      current.expectedBaseRef === policy.trunk
    ) {
      return false;
    }
  }
  return true;
};

const pausedStackResult = (
  layers: StackAdmissionLayerTarget[]
): StackAdmissionControllerResult => ({
  activePullRequest: layers[0]?.pullRequest ?? null,
  disposition: "paused",
  landingConfirmed: false,
  layers: layers.map((target) =>
    layerResult(target, "paused", ["operator-paused"])
  ),
  mergeCommit: null,
  reasons: ["operator-paused"],
  requestId: null,
});

const evaluateUpperAfterLanding = async (
  target: StackAdmissionLayerTarget,
  policy: StackAdmissionControllerPolicy,
  layerDeps: StackAdmissionLayerDependencies,
  now: () => number,
  newMain: string
): Promise<StackAdmissionLayerResult> => {
  let input;
  try {
    input = await layerDeps.observe();
  } catch {
    return layerResult(target, "rebase-required", [
      "rebase-required",
      "observation-unavailable",
    ]);
  }
  const observedNow = now();
  if (!namesSingleSubject(input, target.pullRequest)) {
    return layerResult(target, "rebase-required", [
      "rebase-required",
      "controller-subject-invalid",
    ]);
  }
  const decision = rehearseAdmission(input, {
    ...policy,
    trunk: target.expectedBaseRef,
  });
  const [rehearsalLayer] = decision.layers;
  const observedBase = rehearsalLayer?.base ?? null;
  const observedBaseRef = rehearsalLayer?.baseRef ?? null;
  const rawReasons = [...decision.reasons, ...(rehearsalLayer?.reasons ?? [])];
  const diagnosticReasons =
    observedBaseRef === policy.trunk
      ? rawReasons.filter((reason) => reason !== "stack-relation-mismatch")
      : rawReasons;
  if (!isObservationFresh(input, observedNow, policy.maxObservationAgeMs)) {
    diagnosticReasons.push("observation-expired");
  }
  const baseRefreshRequired = diagnosticReasons.includes(
    "base-refresh-required"
  );
  const needsRebase =
    observedBase !== newMain ||
    observedBaseRef !== policy.trunk ||
    baseRefreshRequired;
  if (needsRebase) {
    return layerResult(target, "rebase-required", [
      "rebase-required",
      ...diagnosticReasons,
    ]);
  }
  return layerResult(target, "blocked", [
    "permit-revision-mismatch",
    ...diagnosticReasons,
  ]);
};

interface UpperObservationSnapshot {
  target: StackAdmissionLayerTarget;
  reasons: string[];
  observed: ObservedLayerHead | null;
  base: string | null;
  baseRef: string | null;
}

const matchesTargetRevision = (
  rehearsalLayer: {
    head: string | null;
    base: string | null;
    baseRef: string | null;
  } | null,
  target: StackAdmissionLayerTarget
): boolean =>
  rehearsalLayer !== null &&
  rehearsalLayer.head === target.expectedHead &&
  rehearsalLayer.base === target.expectedBase &&
  rehearsalLayer.baseRef === target.expectedBaseRef;

const observeUpperSnapshot = async (
  target: StackAdmissionLayerTarget,
  policy: StackAdmissionControllerPolicy,
  layerDeps: StackAdmissionLayerDependencies,
  now: () => number
): Promise<UpperObservationSnapshot> => {
  let input;
  try {
    input = await layerDeps.observe();
  } catch {
    return {
      base: null,
      baseRef: null,
      observed: null,
      reasons: ["observation-unavailable"],
      target,
    };
  }
  const observedNow = now();
  if (!namesSingleSubject(input, target.pullRequest)) {
    return {
      base: null,
      baseRef: null,
      observed: null,
      reasons: ["controller-subject-invalid"],
      target,
    };
  }
  const decision = rehearseAdmission(input, {
    ...policy,
    trunk: target.expectedBaseRef,
  });
  const [rehearsalLayer = null] = decision.layers;
  const reasons = [...decision.reasons, ...(rehearsalLayer?.reasons ?? [])];
  if (!isObservationFresh(input, observedNow, policy.maxObservationAgeMs)) {
    reasons.push("observation-expired");
  }
  if (!matchesTargetRevision(rehearsalLayer, target)) {
    reasons.push("permit-revision-mismatch");
  }
  if (layerDeps.control) {
    try {
      const layerControl = await layerDeps.control();
      if (layerControl.paused) {
        reasons.push("layer-paused");
      }
    } catch {
      reasons.push("control-unavailable");
    }
  }
  const observed =
    hasAdmissionText(rehearsalLayer?.head) &&
    hasAdmissionText(rehearsalLayer?.headRef)
      ? { head: rehearsalLayer.head, headRef: rehearsalLayer.headRef }
      : null;
  return {
    base: rehearsalLayer?.base ?? null,
    baseRef: rehearsalLayer?.baseRef ?? null,
    observed,
    reasons,
    target,
  };
};

const extractObservedHead = (
  input: AdmissionRehearsalInput | null,
  pullRequest: number,
  policy: StackAdmissionControllerPolicy
): ObservedLayerHead | null => {
  if (!input || !namesSingleSubject(input, pullRequest)) {
    return null;
  }
  const [rehearsalLayer] = rehearseAdmission(input, policy).layers;
  if (
    !hasAdmissionText(rehearsalLayer?.head) ||
    !hasAdmissionText(rehearsalLayer?.headRef) ||
    rehearsalLayer.reasons.includes("head-changed") ||
    rehearsalLayer.reasons.includes("observation-unreadable")
  ) {
    return null;
  }
  return { head: rehearsalLayer.head, headRef: rehearsalLayer.headRef };
};

const resolveBottomObservedHead = async (
  captured: AdmissionRehearsalInput | null,
  bottom: StackAdmissionLayerTarget,
  bottomDeps: StackAdmissionLayerDependencies,
  policy: StackAdmissionControllerPolicy
): Promise<ObservedLayerHead | null> => {
  if (captured !== null) {
    return extractObservedHead(captured, bottom.pullRequest, policy);
  }
  try {
    const input = await bottomDeps.observe();
    return extractObservedHead(input, bottom.pullRequest, policy);
  } catch {
    return null;
  }
};

const classifyUpperSnapshots = (
  snapshots: UpperObservationSnapshot[],
  bottomObserved: ObservedLayerHead | null
): StackAdmissionLayerResult[] => {
  const results: StackAdmissionLayerResult[] = [];
  let previousObserved: ObservedLayerHead | null = bottomObserved;
  for (const snapshot of snapshots) {
    const reasons = [...snapshot.reasons];
    if (
      previousObserved === null ||
      snapshot.baseRef !== previousObserved.headRef ||
      snapshot.base !== previousObserved.head
    ) {
      reasons.push("stack-relation-mismatch");
    }
    results.push(
      reasons.length === 0
        ? layerResult(snapshot.target, "waiting-lower", [
            "waiting-for-lower-layer",
          ])
        : layerResult(snapshot.target, "blocked", reasons)
    );
    previousObserved = snapshot.observed;
  }
  return results;
};

/**
 * Coordinates an ordered stack prefix with strict singleton native merge-queue semantics.
 * Only layer 0 may mutate via `runAdmissionController`; upper layers remain strictly read-only.
 */
export const runStackAdmissionController = async (
  policy: StackAdmissionControllerPolicy,
  dependencies: StackAdmissionControllerDependencies
): Promise<StackAdmissionControllerResult> => {
  if (!validStackPolicy(policy)) {
    return {
      activePullRequest: null,
      disposition: "blocked",
      landingConfirmed: false,
      layers: [],
      mergeCommit: null,
      reasons: ["stack-policy-invalid"],
      requestId: null,
    };
  }
  const sharedControl = await dependencies.control();
  if (sharedControl.paused) {
    return pausedStackResult(policy.layers);
  }
  const [bottom, ...upperTargets] = policy.layers;
  if (!bottom) {
    return {
      activePullRequest: null,
      disposition: "blocked",
      landingConfirmed: false,
      layers: [],
      mergeCommit: null,
      reasons: ["stack-policy-invalid"],
      requestId: null,
    };
  }
  const bottomDeps = dependencies.forLayer(bottom, 0);
  const bottomPolicy: AdmissionControllerPolicy = {
    buildkite: policy.buildkite,
    expectedBase: bottom.expectedBase,
    expectedHead: bottom.expectedHead,
    forgeAppId: policy.forgeAppId,
    holdLabel: policy.holdLabel,
    maxObservationAgeMs: policy.maxObservationAgeMs,
    pullRequest: bottom.pullRequest,
    repository: policy.repository,
    trunk: policy.trunk,
  };
  let capturedBottomObservation: AdmissionRehearsalInput | null = null;
  const bottomResult = await runAdmissionController(bottomPolicy, {
    control: async () => {
      const [shared, layerControl] = await Promise.all([
        dependencies.control(),
        bottomDeps.control
          ? bottomDeps.control()
          : Promise.resolve({ live: true, paused: false }),
      ]);
      return {
        live: shared.live && layerControl.live,
        paused: shared.paused || layerControl.paused,
      };
    },
    enqueue: bottomDeps.enqueue,
    now: dependencies.now,
    observe: async () => {
      const input = await bottomDeps.observe();
      capturedBottomObservation = input;
      return input;
    },
    readQueue: bottomDeps.readQueue,
    withLock: bottomDeps.withLock,
  });
  if (bottomResult.disposition === "paused") {
    return pausedStackResult(policy.layers);
  }
  const layers: StackAdmissionLayerResult[] = [
    layerResult(bottom, bottomResult.disposition, bottomResult.reasons, {
      landingConfirmed: bottomResult.landingConfirmed,
      mergeCommit: bottomResult.mergeCommit,
      requestId: bottomResult.requestId,
    }),
  ];
  const newMain =
    bottomResult.disposition === "landed" ? bottomResult.mergeCommit : null;
  let upperResults: StackAdmissionLayerResult[] = [];
  if (upperTargets.length > 0) {
    if (newMain === null) {
      const [bottomObserved, snapshots] = await Promise.all([
        resolveBottomObservedHead(
          capturedBottomObservation,
          bottom,
          bottomDeps,
          policy
        ),
        Promise.all(
          upperTargets.map((target, index) =>
            observeUpperSnapshot(
              target,
              policy,
              dependencies.forLayer(target, index + 1),
              dependencies.now
            )
          )
        ),
      ]);
      upperResults = classifyUpperSnapshots(snapshots, bottomObserved);
    } else {
      upperResults = await Promise.all(
        upperTargets.map((target, index) =>
          evaluateUpperAfterLanding(
            target,
            policy,
            dependencies.forLayer(target, index + 1),
            dependencies.now,
            newMain
          )
        )
      );
    }
  }
  layers.push(...upperResults);
  return {
    activePullRequest: bottom.pullRequest,
    disposition: bottomResult.disposition,
    landingConfirmed: bottomResult.landingConfirmed,
    layers,
    mergeCommit: bottomResult.mergeCommit,
    reasons: bottomResult.reasons,
    requestId: bottomResult.requestId,
  };
};

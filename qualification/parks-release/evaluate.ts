import type {
  Bump,
  CandidateObservation,
  CheckState,
  RegistryState,
  TrialDecision,
  TrialLedger,
  TrialOutcome,
  TrialOwner,
  TrialPolicy,
  TrialStage,
} from "./types.ts";

/**
 * Read-only rehearsal of Forge's proposed automatic release decision for one
 * generated version PR. It returns the next action and its owner. It never
 * signs, enqueues, merges, dispatches or publishes; `wrote` is always false.
 */
export interface TrialResult {
  decision: TrialDecision;
  /** What Forge would record durably. The caller keeps it; nothing is written. */
  ledger: TrialLedger;
}

const decide = (
  stage: TrialStage,
  outcome: TrialOutcome,
  owner: TrialOwner,
  action: string,
  reasons: string[]
): TrialDecision => ({ action, outcome, owner, reasons, stage, wrote: false });

const matches = (path: string, prefixes: string[]): boolean =>
  prefixes.some((prefix) =>
    prefix.endsWith("/") ? path.startsWith(prefix) : path === prefix
  );

const BUMP_ORDER: Bump[] = ["patch", "minor", "major"];

const highestBump = (bumps: Bump[]): Bump | null => {
  let highest: Bump | null = null;
  for (const bump of bumps) {
    if (
      highest === null ||
      BUMP_ORDER.indexOf(bump) > BUMP_ORDER.indexOf(highest)
    ) {
      highest = bump;
    }
  }
  return highest;
};

/** Every required check must pass on this exact commit. Missing or pending waits; failure stops. */
const ciVerdict = (
  policy: TrialPolicy,
  checks: Record<string, CheckState> | undefined,
  sha: string
): { outcome: "passed" | "wait" | "stop"; reasons: string[] } => {
  const states = policy.requiredCi.map((name) => ({
    name,
    state: checks?.[name] ?? "missing",
  }));
  const failed = states.filter((check) => check.state === "failed");
  if (failed.length > 0) {
    return {
      outcome: "stop",
      reasons: failed.map((check) => `ci-failed:${check.name}@${sha}`),
    };
  }
  const open = states.filter((check) => check.state !== "passed");
  return open.length > 0
    ? {
        outcome: "wait",
        reasons: open.map((check) => `ci-${check.state}:${check.name}@${sha}`),
      }
    : { outcome: "passed", reasons: [] };
};

/** Read the release record and registry before anything else. A complete match needs no write. */
const deliveryState = (
  observation: CandidateObservation,
  registry: RegistryState,
  ledger: TrialLedger
): TrialDecision | null => {
  const attempt = ledger.attempts.find(
    (entry) => entry.version === observation.version
  );
  // The bytes Forge authorized, or else the bytes the consumer check tested.
  const expected =
    attempt?.integrity ??
    observation.consumer[observation.versionPr.mergedSha ?? ""]?.integrity ??
    null;
  if (registry.state === "unavailable") {
    return decide(
      "deliver",
      "wait",
      "forge",
      "Read the registry again; an unavailable read is not absence.",
      ["registry-unavailable"]
    );
  }
  if (registry.state === "partial") {
    return decide(
      "deliver",
      "stop",
      "parks-engineering",
      "Hold this line: part of the set is published. Never complete it by inference.",
      registry.missing.map((name) => `missing-from-registry:${name}`)
    );
  }
  if (registry.state === "published") {
    return registry.integrity === expected
      ? decide(
          "deliver",
          "done",
          "forge",
          "Nothing to write: the registry already holds the tested bytes.",
          ["verified-publication"]
        )
      : decide(
          "deliver",
          "stop",
          "parks-engineering",
          "Investigate the registry bytes; never republish or move tags by inference.",
          ["registry-integrity-mismatch"]
        );
  }
  if (attempt?.status === "uncertain" || attempt?.status === "dispatched") {
    return decide(
      "deliver",
      "reconcile",
      "forge",
      "Read the original publisher run and the registry; do not dispatch again.",
      [`attempt-${attempt.status}`]
    );
  }
  if (attempt !== undefined) {
    return decide(
      "deliver",
      "stop",
      "parks-engineering",
      "Find why the recorded attempt ended without a matching publication; keep its record.",
      [`attempt-${attempt.status}-without-publication`]
    );
  }
  return null;
};

const admissionDecision = (
  policy: TrialPolicy,
  observation: CandidateObservation
): TrialDecision => {
  const pr = observation.versionPr;
  if (pr.author !== policy.versionPrAuthor) {
    return decide(
      "admit",
      "stop",
      "parks-engineering",
      "Find who opened the version PR.",
      [`unexpected-author:${pr.author}`]
    );
  }
  if (pr.baseSha !== observation.mainTip) {
    return decide(
      "admit",
      "wait",
      "forge",
      "Wait for the Changesets writer to refresh the version PR from main.",
      ["stale-head"]
    );
  }
  const uncovered = observation.sourcePullRequests.filter(
    (source) =>
      source.changesets.length === 0 &&
      source.files.some((path) => matches(path, policy.packageInputs))
  );
  if (uncovered.length > 0) {
    return decide(
      "admit",
      "repair",
      "parks-engineering",
      "Add the missing changesets, then evaluate the refreshed version PR.",
      uncovered.map((source) => `source-without-changeset:#${source.number}`)
    );
  }
  const bump = highestBump(observation.changesets.map((entry) => entry.bump));
  if (bump === null) {
    return decide(
      "admit",
      "stop",
      "parks-engineering",
      "Find why the version PR has no changesets.",
      ["no-changesets"]
    );
  }
  if (!policy.automaticBumps.includes(bump)) {
    return decide(
      "admit",
      "stop",
      "release-owner",
      `Decide the migration and timing for this ${bump} release.`,
      [`bump-not-automatic:${bump}`]
    );
  }
  const otherDiagnostics = observation.diffDiagnostics.filter(
    (diagnostic) => !diagnostic.endsWith(" bun.lock")
  );
  if (otherDiagnostics.length > 0) {
    return decide(
      "admit",
      "stop",
      "parks-engineering",
      "Remove the unexpected generated edits.",
      otherDiagnostics
    );
  }
  const lock = observation.lockfile;
  if (lock.result === "changed") {
    return decide(
      "admit",
      "stop",
      "parks-engineering",
      "Find why the version PR changes dependencies.",
      [`lockfile-changed:${lock.detail}`]
    );
  }
  if (lock.result === "unknown-format") {
    return decide(
      "admit",
      "repair",
      "parks-engineering",
      "Teach the Parks lockfile comparison this format, then evaluate again.",
      [`lockfile-unknown-format:${lock.detail}`]
    );
  }
  const ci = ciVerdict(policy, observation.ci[pr.headSha], pr.headSha);
  if (ci.outcome !== "passed") {
    return ci.outcome === "wait"
      ? decide(
          "admit",
          "wait",
          "forge",
          "Wait for CI on the exact head.",
          ci.reasons
        )
      : decide(
          "admit",
          "stop",
          "parks-engineering",
          "Fix the failing check on the version PR.",
          ci.reasons
        );
  }
  return decide(
    "admit",
    "advance",
    "forge",
    "Let the existing Parks queue workflow enqueue this exact head.",
    [`bump:${bump}`, `head:${pr.headSha}`]
  );
};

const qualifyDecision = (
  policy: TrialPolicy,
  observation: CandidateObservation,
  mergedSha: string
): TrialDecision => {
  const tip = observation.mainTip;
  const reasons: string[] = [];
  if (tip !== mergedSha) {
    const moved = observation.movedFiles;
    if (moved === null) {
      return decide(
        "qualify",
        "repair",
        "forge",
        "Collect the files that changed on main since the merge.",
        ["moved-files-unknown"]
      );
    }
    if (moved.some((path) => matches(path, policy.packageInputs))) {
      return decide(
        "qualify",
        "wait",
        "forge",
        "Main now ships unversioned package changes; release them in the next cut.",
        ["package-inputs-moved"]
      );
    }
    if (moved.some((path) => matches(path, policy.releaseMachinery))) {
      reasons.push("release-machinery-moved");
    }
  }
  const ci = ciVerdict(policy, observation.ci[tip], tip);
  if (ci.outcome !== "passed") {
    return ci.outcome === "wait"
      ? decide(
          "qualify",
          "wait",
          "forge",
          "Wait for CI on the commit the publisher would run.",
          ci.reasons
        )
      : decide(
          "qualify",
          "stop",
          "parks-engineering",
          "Fix the failing check on main.",
          ci.reasons
        );
  }
  const tested = observation.consumer[mergedSha];
  const current = observation.consumer[tip];
  const failedConsumer = [...new Set([mergedSha, tip])].filter(
    (sha) => observation.consumer[sha]?.state === "failed"
  );
  if (failedConsumer.length > 0) {
    return decide(
      "qualify",
      "stop",
      "parks-engineering",
      "Fix the failing packed consumer check.",
      failedConsumer.map((sha) => `consumer-check-failed@${sha}`)
    );
  }
  if (tested?.state !== "passed" || current?.state !== "passed") {
    return decide(
      "qualify",
      "wait",
      "forge",
      "Wait for the packed consumer check.",
      ["consumer-check-missing"]
    );
  }
  if (tested.integrity === null) {
    return decide(
      "qualify",
      "repair",
      "parks-engineering",
      "Record the digest of the archive the consumer check tested, then evaluate again.",
      ["tested-digest-unrecorded"]
    );
  }
  if (tested.integrity !== current.integrity) {
    return decide(
      "qualify",
      "repair",
      "parks-engineering",
      "Make the pack reproducible: the archive differs from the one tested.",
      ["artifact-digest-mismatch"]
    );
  }
  if (tip !== mergedSha) {
    return decide(
      "qualify",
      "stop",
      "release-owner",
      `Decide whether npm provenance may name ${tip.slice(0, 7)} while the tag names ${mergedSha.slice(0, 7)}, or have the publisher accept the tag.`,
      [...reasons, "provenance-source-differs-from-tag"]
    );
  }
  if (!policy.grant) {
    return decide(
      "qualify",
      "stop",
      "release-owner",
      `Grant automatic delivery for ${policy.packages.join(", ")} on ${policy.channel}, or deliver it the existing way.`,
      ["no-standing-grant"]
    );
  }
  return decide(
    "deliver",
    "advance",
    "forge",
    "Sign one authorization and dispatch the publisher once.",
    [`source:${tip}`]
  );
};

const holdsLine = (reason: string): boolean =>
  reason.startsWith("missing-from-registry:") ||
  reason === "registry-integrity-mismatch";

const claimedIntegrity = (observation: CandidateObservation): string =>
  observation.consumer[observation.versionPr.mergedSha ?? ""]?.integrity ?? "";

export const evaluateCandidate = (
  policy: TrialPolicy,
  observation: CandidateObservation,
  registry: RegistryState,
  ledger: TrialLedger
): TrialResult => {
  const identity = `${policy.packages.join("+")}@${observation.version}`;
  const line = `${policy.packages.join("+")}#${policy.channel}`;
  const stage: TrialStage =
    observation.versionPr.mergedSha === null ? "admit" : "qualify";
  const next: TrialLedger = structuredClone(ledger);
  const finish = (decision: TrialDecision): TrialResult => {
    if (!next.seenEvents.includes(observation.eventId)) {
      next.seenEvents.push(observation.eventId);
    }
    if (decision.outcome === "done") {
      next.pending = Object.fromEntries(
        Object.entries(next.pending).filter(([key]) => key !== line)
      );
    } else if (decision.stage === "deliver" && decision.outcome === "advance") {
      next.pending[line] = identity;
      // Record the claim before the dispatch instruction, so a fresh event for the
      // same release reconciles instead of dispatching again.
      next.attempts.push({
        integrity: claimedIntegrity(observation),
        sourceSha: observation.mainTip,
        status: "dispatched",
        version: observation.version,
      });
    } else if (
      decision.stage === "deliver" &&
      decision.reasons.some((reason) => holdsLine(reason))
    ) {
      // A partial or mismatched publication holds the line until someone resolves it.
      next.pending[line] = identity;
    }
    return { decision, ledger: next };
  };
  if (ledger.seenEvents.includes(observation.eventId)) {
    return {
      decision: decide(
        stage,
        "wait",
        "forge",
        "Ignore the repeated event; it adds no evidence.",
        ["duplicate-event"]
      ),
      ledger: next,
    };
  }
  const pending = ledger.pending[line];
  if (pending !== undefined && pending !== identity) {
    return finish(
      decide(
        stage,
        "wait",
        "forge",
        `Finish ${pending} before starting another release on this line.`,
        ["line-has-pending-release"]
      )
    );
  }
  const delivered = deliveryState(observation, registry, ledger);
  if (delivered !== null) {
    return finish(delivered);
  }
  if (observation.versionPr.labels.includes(policy.holdLabel)) {
    return finish(
      decide(
        stage,
        "stop",
        "hold-owner",
        "Wait for whoever placed the hold to clear it.",
        [`hold:${policy.holdLabel}`]
      )
    );
  }
  const { mergedSha } = observation.versionPr;
  return finish(
    mergedSha === null
      ? admissionDecision(policy, observation)
      : qualifyDecision(policy, observation, mergedSha)
  );
};

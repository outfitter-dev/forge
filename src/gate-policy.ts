import { isDeepStrictEqual } from "node:util";

import { VERIFICATION_TIERS } from "./evidence-types.ts";
import type {
  AdversarialCheckMetadata,
  ProducerPolicy,
} from "./evidence-types.ts";
import {
  array,
  choice,
  invalid,
  object,
  producer,
  repository,
  text,
} from "./evidence-validation-primitives.ts";
import { parseFindingSourcesPolicy } from "./finding-source-policy.ts";
import type { FindingSourcesPolicy } from "./finding-source-policy.ts";
import { parseGateCodexReviewPolicy } from "./gate-codex-policy.ts";
import { parseGateReviewAdapters } from "./gate-review-adapters.ts";
import type {
  CheckReceiptExpectation,
  TieredCheckReceiptMapping,
} from "./normalize-check-receipts.ts";
import { reviewAdapterRegistry } from "./review-adapter-registry.ts";
import type {
  GateReviewAdapterPolicy,
  ReviewAdapterRegistry,
} from "./review-collection-types.ts";
import { validateAdversarialMetadata } from "./validate-tiered-verification.ts";

/**
 * The trusted policy `forge gate` judges one pull request under. The invoker
 * guarantees it comes from a trusted revision and never from the pull request
 * under evaluation; nothing here can check that.
 */
export interface GatePolicy {
  schemaVersion: 2;
  kind: "forge-gate-policy";
  /**
   * An `EvidencePolicyV2`, passed to the evaluator as it is. Only the fields
   * named here were checked; the evaluator validates the whole of it.
   */
  evidence: Record<string, unknown> & {
    schemaVersion: 2;
    repository: string;
    collector: ProducerPolicy;
    verification: ProducerPolicy;
  };
  /** For each verification gate, the declared check ID that satisfies it. */
  checks: CheckReceiptExpectation["checks"];
  /** Optional trusted receipt-to-tier mappings for policy verificationTiers. */
  tieredChecks?: TieredCheckReceiptMapping[];
  /** Explicit optional hosted collector adoption, distinct from eligible evaluator reviewers. */
  reviewAdapters: GateReviewAdapterPolicy[];
  /** Opted-in reporting coverage and native thread resolution, separate from clean-review eligibility. */
  findingSources?: FindingSourcesPolicy;
  /**
   * How a repository adopts the collector's rule for `mergeAuthorized`: the
   * head branch is in the base repository and the pull request does not carry
   * `holdLabel`. Naming a hold label anywhere else never adopts it.
   */
  mergeAuthorization: {
    rule: "same-repository-unless-held";
    holdLabel: string;
  };
}

const KIND = "forge-gate-policy";
const RULE = "same-repository-unless-held";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A producer and fingerprint in the evaluator's own form, with nothing beside them. */
const issuer = (value: unknown, path: string): ProducerPolicy => {
  const result = producer(value, path);
  return {
    producer: text(result.producer, `${path}.producer`),
    runtimeFingerprint: text(
      result.runtimeFingerprint,
      `${path}.runtimeFingerprint`
    ),
  };
};

const evidence = (value: unknown, path: string): GatePolicy["evidence"] => {
  if (!isRecord(value)) {
    return invalid(path, "expected a JSON object");
  }
  choice(value.schemaVersion, `${path}.schemaVersion`, [2]);
  repository(value.repository, `${path}.repository`);
  return {
    ...value,
    collector: issuer(value.collector, `${path}.collector`),
    repository: text(value.repository, `${path}.repository`),
    schemaVersion: 2,
    verification: issuer(value.verification, `${path}.verification`),
  };
};

const parseTieredCheckMappings = (
  value: unknown,
  path: string
): TieredCheckReceiptMapping[] => {
  const items = array(value, path);
  if (items.length === 0) {
    invalid(path, "at least one tiered check receipt mapping is required");
  }
  const seenIds = new Set<string>();
  return items.map((item, index) => {
    const location = `${path}[${index}]`;
    const entry = object(item, location, [
      "checkId",
      "id",
      "tier",
      "adversarial",
    ]);
    const checkId = text(entry.checkId, `${location}.checkId`);
    const id = text(entry.id, `${location}.id`);
    if (seenIds.has(id)) {
      invalid(`${location}.id`, "duplicate tiered check mapping id");
    }
    seenIds.add(id);
    const { adversarial, tier } = entry;
    choice(tier, `${location}.tier`, VERIFICATION_TIERS);
    let parsedAdversarial: AdversarialCheckMetadata | undefined;
    if (Object.hasOwn(entry, "adversarial")) {
      validateAdversarialMetadata(adversarial, `${location}.adversarial`);
      parsedAdversarial = adversarial;
    }
    return {
      checkId,
      id,
      tier,
      ...(parsedAdversarial === undefined
        ? {}
        : { adversarial: parsedAdversarial }),
    };
  });
};

const parseOptionalTieredChecks = (
  root: Record<string, unknown>,
  legacy: boolean
): TieredCheckReceiptMapping[] | undefined => {
  if (!Object.hasOwn(root, "tieredChecks")) {
    return undefined;
  }
  if (legacy) {
    invalid("gatePolicy.tieredChecks", "requires policy schema version 2");
  }
  return parseTieredCheckMappings(root.tieredChecks, "gatePolicy.tieredChecks");
};

/** The collector's rule for a hold label: printable ASCII with no space at either end. */
const holdLabel = (value: unknown, path: string): string => {
  const label = text(value, path);
  return /^[ -~]+$/u.test(label)
    ? label
    : invalid(path, "expected printable ASCII");
};

/**
 * Checks schema 1 or 2 JSON and returns the neutral runtime representation as a new
 * object. Every level takes exactly its own fields, except `evidence`, whose
 * remaining fields are the evaluator's to check. An issue names a field and
 * what was expected, and never holds the field's value.
 *
 * @throws {InvalidEvidenceError} With the path of the first field that is not as described.
 */
export const parseGatePolicy = (
  value: unknown,
  registry: ReviewAdapterRegistry = reviewAdapterRegistry
): GatePolicy => {
  // Checked on a detached copy, so what is returned is what was checked.
  const root = object(structuredClone(value), "gatePolicy", [
    "schemaVersion",
    "kind",
    "evidence",
    "checks",
    "tieredChecks",
    "mergeAuthorization",
    "codexReview",
    "reviewAdapters",
    "findingSources",
  ]);
  choice(root.schemaVersion, "gatePolicy.schemaVersion", [1, 2]);
  const legacy = root.schemaVersion === 1;
  if (legacy && Object.hasOwn(root, "findingSources")) {
    invalid("gatePolicy.findingSources", "requires policy schema version 2");
  }
  const unsupported = legacy ? "reviewAdapters" : "codexReview";
  if (Object.hasOwn(root, unsupported)) {
    invalid(
      `gatePolicy.${unsupported}`,
      "unsupported for this policy schema version"
    );
  }
  choice(root.kind, "gatePolicy.kind", [KIND]);
  const checks = object(root.checks, "gatePolicy.checks", [
    "lint",
    "test",
    "build",
  ]);
  const authorization = object(
    root.mergeAuthorization,
    "gatePolicy.mergeAuthorization",
    ["rule", "holdLabel"]
  );
  // A policy that names no rule, or another one, has not adopted this one.
  choice(authorization.rule, "gatePolicy.mergeAuthorization.rule", [RULE]);
  const checkedEvidence = evidence(root.evidence, "gatePolicy.evidence");
  const findingSources = Object.hasOwn(root, "findingSources")
    ? parseFindingSourcesPolicy(root.findingSources)
    : undefined;
  const tieredChecks = parseOptionalTieredChecks(root, legacy);
  let reviewAdapters: GateReviewAdapterPolicy[];
  if (legacy) {
    reviewAdapters = [];
    if (Object.hasOwn(root, "codexReview")) {
      if (!Object.hasOwn(registry, "codex-github")) {
        invalid("gatePolicy.codexReview", "legacy adapter is not installed");
      }
      const configuration = parseGateCodexReviewPolicy(
        root.codexReview,
        checkedEvidence
      );
      reviewAdapters.push({
        adapter: "codex-github",
        configuration,
        reviewer: configuration.reviewer,
      });
    }
  } else {
    reviewAdapters = parseGateReviewAdapters(
      root.reviewAdapters,
      checkedEvidence,
      registry
    );
  }

  const { agentReview } = checkedEvidence;
  if (isRecord(agentReview)) {
    const authority =
      findingSources === undefined
        ? undefined
        : {
            policyDigest: findingSources.policyDigest,
            policyRevision: findingSources.policyRevision,
            reviewers: findingSources.sources.map((source) => source.reviewer),
            sourceAccounts: findingSources.sources.map(
              ({ reviewer, accountId, actorType }) => ({
                accountId,
                actorType,
                reviewer,
              })
            ),
          };
    if (
      Object.hasOwn(agentReview, "findingSources") &&
      !isDeepStrictEqual(agentReview.findingSources, authority)
    ) {
      invalid(
        "gatePolicy.evidence.agentReview.findingSources",
        "must match the declared finding source policy"
      );
    }
    if (authority !== undefined) {
      checkedEvidence.agentReview = {
        ...agentReview,
        findingSources: authority,
      };
    }
  } else if (findingSources !== undefined) {
    invalid(
      "gatePolicy.evidence.agentReview",
      "expected an agent review policy"
    );
  }

  return {
    checks: {
      build: text(checks.build, "gatePolicy.checks.build"),
      lint: text(checks.lint, "gatePolicy.checks.lint"),
      test: text(checks.test, "gatePolicy.checks.test"),
    },
    evidence: checkedEvidence,
    kind: KIND,
    mergeAuthorization: {
      holdLabel: holdLabel(
        authorization.holdLabel,
        "gatePolicy.mergeAuthorization.holdLabel"
      ),
      rule: RULE,
    },
    reviewAdapters,
    ...(findingSources === undefined ? {} : { findingSources }),
    ...(tieredChecks === undefined ? {} : { tieredChecks }),
    schemaVersion: 2,
  };
};

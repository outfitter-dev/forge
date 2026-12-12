import {
  digestOf,
  snapshot,
  validAuthorization,
} from "./release-authorization-validation.ts";
import { reconcileRelease } from "./release-reconcile.ts";
import type {
  ReleaseReconcileDocument,
  ReleaseReconcileIO,
} from "./release-reconcile.ts";

export interface CheckReleaseDependencyOptions {
  /** Pinned by the owning release plan, independently of callbacks and replay inputs. */
  edge: {
    dependentDigest: string;
    prerequisiteDigest: string;
    registry: string;
  };
  dependent: unknown;
  prerequisite: unknown;
  /** Optional read access to the prerequisite's own publisher run. */
  prerequisiteRun?: { runId: number; token: string };
}

export type ReleaseDependencyResult =
  | {
      kind: "forge-release-dependency";
      schemaVersion: 1;
      decision: "satisfied" | "pending" | "failed" | "blocked";
      dependentDigest: string;
      prerequisite: ReleaseReconcileDocument;
    }
  | {
      kind: "forge-release-dependency-input-error";
      schemaVersion: 1;
      decision: "blocked";
      diagnostic: string;
    };

const inputError = (diagnostic: string): ReleaseDependencyResult => ({
  decision: "blocked",
  diagnostic,
  kind: "forge-release-dependency-input-error",
  schemaVersion: 1,
});

/**
 * Check one pinned cross-repository edge. A notification can prompt a new
 * observation, but cannot satisfy the edge. This never spends an authorization.
 */
export const checkReleaseDependency = async (
  options: CheckReleaseDependencyOptions,
  io: ReleaseReconcileIO
): Promise<ReleaseDependencyResult> => {
  const { dependentDigest, prerequisiteDigest, registry } = options.edge;
  const dependent = snapshot(options.dependent);
  const prerequisite = snapshot(options.prerequisite);
  if (!validAuthorization(dependent) || !validAuthorization(prerequisite)) {
    return inputError("Invalid release authorization");
  }
  if (
    digestOf(dependent) !== dependentDigest ||
    digestOf(prerequisite) !== prerequisiteDigest
  ) {
    return inputError(
      "Release authorization does not match the pinned dependency"
    );
  }
  if (
    dependent.sourceRepository.toLowerCase() ===
      prerequisite.sourceRepository.toLowerCase() ||
    dependent.releaseId === prerequisite.releaseId ||
    dependent.packageName === prerequisite.packageName
  ) {
    return inputError(
      "Expected distinct repositories, release IDs and packages"
    );
  }
  if (
    dependent.publisher.repository !== dependent.sourceRepository ||
    prerequisite.publisher.repository !== prerequisite.sourceRepository
  ) {
    return inputError("Each source repository must own its publisher");
  }
  if (typeof registry !== "string") {
    return inputError("Missing dependency registry");
  }

  const run = options.prerequisiteRun;
  const receipt = await reconcileRelease(
    {
      authorization: prerequisite,
      noWait: true,
      registry,
      ...(run === undefined ? {} : { runId: run.runId, token: run.token }),
    },
    io
  );
  if (receipt.kind === "forge-release-reconcile-input-error") {
    return inputError(receipt.diagnostic);
  }
  return {
    decision: receipt.status === "published" ? "satisfied" : receipt.status,
    dependentDigest,
    kind: "forge-release-dependency",
    prerequisite: receipt,
    schemaVersion: 1,
  };
};

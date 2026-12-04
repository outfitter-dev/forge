/** The GitHub-hosted workflow allowed to perform the npm write for one release. */
export interface ReleasePublisher {
  /** `owner/name` of the repository that holds the workflow. */
  repository: string;
  /** Workflow file path, for example `.github/workflows/npm-publish.yml`. */
  workflowPath: string;
  /** Exact 40-hex commit of the workflow definition. */
  workflowSha: string;
  /** GitHub environment named by the npm trusted publisher. */
  environment: string;
  /** GitHub login allowed to dispatch the workflow, normally Forge's App bot. */
  dispatcher: string;
}

/** Everything one Forge release authorization binds. Forge issues it; nothing else may widen it. */
export interface ReleaseAuthorization {
  releaseId: string;
  /** `owner/name` of the product repository the tarball was built from. */
  sourceRepository: string;
  sourceSha: string;
  publisher: ReleasePublisher;
  packageName: string;
  version: string;
  tag: string;
  /** Canonical SHA-512 SRI of the independently tested tarball. */
  integrity: string;
  /** Whole-second UTC instant after which the authorization cannot be used. */
  expiresAt: string;
}

/** One authorization already consumed, as recorded in Forge's ledger. */
export interface ConsumedReleaseAuthorization {
  releaseId: string;
  digest: string;
}

export type AuthorizationClaimReason =
  | "invalid-authorization"
  | "invalid-ledger"
  | "expired"
  | "replayed"
  | "release-id-reused";

export type AuthorizationClaimDecision =
  | { decision: "claim"; digest: string; entry: ConsumedReleaseAuthorization }
  | {
      decision: "refuse";
      digest: string | null;
      reason: AuthorizationClaimReason;
    };

/** What a publisher run observed about itself and the tarball it is about to publish. */
export interface PublishDispatchObservation {
  /** Digest the dispatch carried, recomputed by the workflow from its inputs. */
  digest: string;
  publisherRepository: string;
  workflowPath: string;
  workflowSha: string;
  environment: string;
  triggeringActor: string;
  sourceSha: string;
  packageName: string;
  version: string;
  tag: string;
  /** SHA-512 SRI of the tarball the workflow packed or downloaded. */
  integrity: string;
  /** Whole-second UTC instant the check ran. */
  observedAt: string;
}

export type PublishDispatchReason =
  | "invalid-authorization"
  | "invalid-observation"
  | "digest-mismatch"
  | "expired"
  | "publisher-mismatch"
  | "dispatcher-mismatch"
  | "source-mismatch"
  | "package-mismatch"
  | "integrity-mismatch";

export interface PublishDispatchDecision {
  decision: "publish" | "refuse";
  digest: string | null;
  reasons: PublishDispatchReason[];
}

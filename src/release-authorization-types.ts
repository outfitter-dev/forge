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
  | "invalid-clock"
  | "invalid-ledger"
  | "lifetime-too-long"
  | "expired"
  | "replayed"
  | "release-id-reused";

export type AuthorizationClaimDecision =
  | {
      decision: "claim";
      digest: string;
      entry: ConsumedReleaseAuthorization;
      /** The exact snapshot that was validated and digested. Build the dispatch from this, not the caller's object. */
      authorization: ReleaseAuthorization;
    }
  | {
      decision: "refuse";
      digest: string | null;
      reason: AuthorizationClaimReason;
    };

/** What a publisher run observed about itself and the tarball it is about to publish. */
export interface PublishDispatchObservation {
  /**
   * The digest Forge put in the dispatch, as a separate input. The run cannot
   * see Forge's ledger; this digest and the triggering actor are its only link
   * to Forge's claim.
   */
  digest: string;
  publisherRepository: string;
  workflowPath: string;
  workflowSha: string;
  environment: string;
  triggeringActor: string;
  /** `owner/name` of the repository the run actually checked out. */
  sourceRepository: string;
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
  | "integrity-mismatch"
  /** Only `forge release publish-check` reports this: the digest's signature is not Forge's. */
  | "signature-invalid";

export interface PublishDispatchDecision {
  decision: "publish" | "refuse";
  digest: string | null;
  reasons: PublishDispatchReason[];
}

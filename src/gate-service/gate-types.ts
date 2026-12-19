import type { KnownCandidate } from "./candidate-landing.ts";
import type { Decided } from "./gate-reading.ts";
import type { Fetch } from "./github-app.ts";

/** Worker bindings. Secrets are optional so a missing one fails closed, not at load. */
export interface GateEnv {
  /** GitHub status context Buildkite posts for the gate pipeline. */
  BUILDKITE_STATUS_CONTEXT: string;
  /** GitHub user ID of `buildkite[bot]`, the only author the gate trusts. */
  BUILDKITE_STATUS_CREATOR_ID: string;
  /** Label that holds a pull request: the gate fails while it is applied. */
  FORGE_HOLD_LABEL: string;
  FORGE_REPOSITORY: string;
  /** Optional JSON map of `owner/repo` -> `buildkite/<slug>` status contexts. */
  FORGE_REPOSITORIES?: string | undefined;
  GITHUB_APP_CLIENT_ID?: string;
  /** `secret_key` binding: a non-extractable RS256 signing key. */
  GITHUB_APP_PRIVATE_KEY?: CryptoKey | undefined;
  GITHUB_ORGANIZATION: string;
  GITHUB_WEBHOOK_SECRET?: string;
  PUBLIC_URL: string;
}

export interface GateDeps {
  /**
   * Retains revocation work when current queue eligibility becomes unsafe.
   * `keep` names generated SHAs that the same read qualified as live entrants.
   */
  invalidateCandidates?: (keep?: ReadonlySet<string>) => Promise<void>;
  knownCandidate?: (sha: string) => KnownCandidate | undefined;
  publish?: (
    sha: string,
    decided: Decided,
    write: (value: Decided) => Promise<number>
  ) => Promise<number>;
  dispatch?: (job: GateJob) => Promise<void>;
  env: GateEnv;
  fetch: Fetch;
  now: () => number;
  log: (event: Record<string, unknown>) => void;
  /** Waits before a re-read; tests pass a fake that does not wait. */
  sleep: (ms: number) => Promise<void>;
  /** Keeps work alive after the response (Worker `ctx.waitUntil`). */
  waitUntil: (work: Promise<unknown>) => void;
}

export interface GateJob {
  repository?: string;
  source: string;
  sha: string;
  options: EvaluateOptions;
}

export type EvaluationResult =
  | {
      outcome: "reported";
      checkRunId: number;
      /** True when a read after posting changed the verdict and it was posted again. */
      corrected: boolean;
      latencyMs: number;
      /** Set when the read after posting failed; the posted verdict stands unchecked. */
      recheckError?: string;
      /** Extra reads made because GitHub's API had not yet shown the final status. */
      lagRetries?: number;
    }
  | { outcome: "skipped"; reason: string; lagRetries?: number };

export interface EvaluateOptions {
  /** A PR event also refreshes its live queue candidate, if there is one. */
  refreshPull?: number;
  /** A source-head rebuild also refreshes the candidate built from that head. */
  refreshHead?: boolean;
  /**
   * Set when a webhook announced a final status for the commit. GitHub can
   * send that event before its API lists the status, so a read that still
   * sees no final trusted status is repeated after short waits.
   */
  awaitFinal?: boolean;
  refreshAll?: boolean;
}

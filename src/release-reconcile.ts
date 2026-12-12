import type {
  NpmObservationPolicy,
  NpmObservationResult,
  NpmPublication,
} from "./npm-evidence-types.ts";
import { observeNpmPublications } from "./observe-npm-publications.ts";
import type { ReleaseAuthorization } from "./release-authorization-types.ts";
import {
  releaseAuthorizationDigest,
  snapshot,
  validAuthorization,
} from "./release-authorization-validation.ts";
import { authorizedPublication } from "./release-authorization.ts";
import {
  createNpmRegistryReader,
  pollGitHubActionsRun,
  validateRegistryUrl,
} from "./release-reconcile-http.ts";
import type {
  ReleaseReconcileIO,
  ReleaseRunObservation,
} from "./release-reconcile-http.ts";

export {
  abortableSleep,
  createNpmRegistryReader,
  npmPackumentUrl,
  parseGitHubActionsRun,
  readGitHubActionsRun,
  validateRegistryUrl,
} from "./release-reconcile-http.ts";
export type {
  ReleaseFetch,
  ReleaseReconcileIO,
  ReleaseRunErrorReason,
  ReleaseRunObservation,
} from "./release-reconcile-http.ts";

export const DEFAULT_NPM_REGISTRY = "https://registry.npmjs.org";
export const SLSA_PROVENANCE_PREDICATE_V1 = "https://slsa.dev/provenance/v1";
export const DEFAULT_RECONCILE_TIMEOUT_MS = 300_000;
export const DEFAULT_RECONCILE_MAX_ATTEMPTS = 20;
export const DEFAULT_RECONCILE_INITIAL_DELAY_MS = 3000;
export const DEFAULT_RECONCILE_MAX_DELAY_MS = 30_000;

export const MAX_RECONCILE_TIMEOUT_MS = 900_000;
export const MAX_RECONCILE_ATTEMPTS = 1000;

export type ReleaseReconcileStatus =
  | "published"
  | "pending"
  | "blocked"
  | "failed";

export interface ReleaseReconcileDocument {
  digest: string;
  kind: "forge-release-reconcile";
  observation: NpmObservationResult;
  publication: NpmPublication;
  registry: string;
  releaseId: string;
  run: ReleaseRunObservation | null;
  schemaVersion: 1;
  status: ReleaseReconcileStatus;
}

export interface ReleaseReconcileInputError {
  diagnostic: string;
  kind: "forge-release-reconcile-input-error";
  schemaVersion: 1;
}

export interface ReconcileReleaseOptions {
  authorization: unknown;
  initialDelayMs?: number;
  maxAttempts?: number;
  maxDelayMs?: number;
  noWait?: boolean;
  registry?: string;
  runId?: number;
  timeoutMs?: number;
  token?: string;
}

const inputError = (diagnostic: string): ReleaseReconcileInputError => ({
  diagnostic,
  kind: "forge-release-reconcile-input-error",
  schemaVersion: 1,
});

/**
 * Deterministic reconciliation decision from registry observation and optional
 * GitHub Actions run observation. Registry readback is the source of truth for
 * publication: exact integrity, dist-tag, and SLSA v1 provenance prove
 * `"published"` even if the Actions run reported `"failure"`.
 */
export const decideReleaseReconciliation = (
  observation: NpmObservationResult,
  run: ReleaseRunObservation | null
): ReleaseReconcileStatus => {
  if (observation.complete) {
    return "published";
  }
  if (
    observation.stopped === "blocked" ||
    observation.stopped === "invalid-input" ||
    observation.packages.some(
      (item) =>
        item.state === "conflict" ||
        item.state === "invalid" ||
        item.state === "unavailable"
    )
  ) {
    return "blocked";
  }
  if (run === null) {
    return "pending";
  }
  if (run.status === "unavailable") {
    return "blocked";
  }
  if (run.status !== "completed" || run.conclusion === "success") {
    return "pending";
  }
  if (
    observation.attempts < 1 ||
    observation.packages.length === 0 ||
    !observation.packages.some((item) => item.state === "incomplete")
  ) {
    return "pending";
  }
  return "failed";
};

const boundedPositiveInteger = (value: number, max: number): boolean =>
  Number.isSafeInteger(value) && value > 0 && value <= max;

interface ValidatedReconcileConfig {
  authorization: ReleaseAuthorization;
  digest: string;
  initialDelayMs: number;
  maxAttempts: number;
  maxDelayMs: number;
  noWait: boolean;
  publication: NpmPublication;
  registry: string;
  runId: number | undefined;
  timeoutMs: number;
  token: string | undefined;
}

const validateDelayOptions = (
  options: ReconcileReleaseOptions
):
  | { initialDelayMs: number; maxDelayMs: number; ok: true }
  | { error: ReleaseReconcileInputError; ok: false } => {
  const initialDelayMs =
    options.initialDelayMs ?? DEFAULT_RECONCILE_INITIAL_DELAY_MS;
  const maxDelayMs = options.maxDelayMs ?? DEFAULT_RECONCILE_MAX_DELAY_MS;
  if (
    !boundedPositiveInteger(initialDelayMs, MAX_RECONCILE_TIMEOUT_MS) ||
    !boundedPositiveInteger(maxDelayMs, MAX_RECONCILE_TIMEOUT_MS) ||
    initialDelayMs > maxDelayMs
  ) {
    return {
      error: inputError(
        `Delay options must be integers between 1 and ${MAX_RECONCILE_TIMEOUT_MS} with initialDelayMs <= maxDelayMs`
      ),
      ok: false,
    };
  }
  return { initialDelayMs, maxDelayMs, ok: true };
};

const validateReconcileConfig = (
  options: ReconcileReleaseOptions
):
  | { config: ValidatedReconcileConfig; ok: true }
  | { error: ReleaseReconcileInputError; ok: false } => {
  const copy = snapshot(options.authorization);
  if (!validAuthorization(copy)) {
    return { error: inputError("Invalid release authorization"), ok: false };
  }
  const digest = releaseAuthorizationDigest(copy);
  const publication = authorizedPublication(copy);
  if (digest === null || publication === null) {
    return { error: inputError("Invalid release authorization"), ok: false };
  }
  const registry = validateRegistryUrl(
    options.registry ?? DEFAULT_NPM_REGISTRY
  );
  if (registry === null) {
    return {
      error: inputError(
        "--registry must be an https URL (or http localhost/loopback) without credentials or query"
      ),
      ok: false,
    };
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_RECONCILE_TIMEOUT_MS;
  if (!boundedPositiveInteger(timeoutMs, MAX_RECONCILE_TIMEOUT_MS)) {
    return {
      error: inputError(
        `--timeout-ms must be an integer between 1 and ${MAX_RECONCILE_TIMEOUT_MS}`
      ),
      ok: false,
    };
  }
  const noWait = options.noWait ?? false;
  const maxAttempts =
    options.maxAttempts ?? (noWait ? 1 : DEFAULT_RECONCILE_MAX_ATTEMPTS);
  if (!boundedPositiveInteger(maxAttempts, MAX_RECONCILE_ATTEMPTS)) {
    return {
      error: inputError(
        `--max-attempts must be an integer between 1 and ${MAX_RECONCILE_ATTEMPTS}`
      ),
      ok: false,
    };
  }
  if (options.runId !== undefined) {
    if (!Number.isSafeInteger(options.runId) || options.runId <= 0) {
      return {
        error: inputError("--run-id must be a positive integer"),
        ok: false,
      };
    }
    if (options.token === undefined || options.token.length === 0) {
      return {
        error: inputError("Missing FORGE_RELEASE_GITHUB_TOKEN"),
        ok: false,
      };
    }
  }
  const delays = validateDelayOptions(options);
  if (!delays.ok) {
    return delays;
  }
  return {
    config: {
      authorization: copy,
      digest,
      initialDelayMs: delays.initialDelayMs,
      maxAttempts,
      maxDelayMs: delays.maxDelayMs,
      noWait,
      publication,
      registry,
      runId: options.runId,
      timeoutMs,
      token: options.token,
    },
    ok: true,
  };
};

const computeObservationPolicy = (
  config: ValidatedReconcileConfig,
  remainingMs: number
): NpmObservationPolicy | null => {
  if (!Number.isFinite(remainingMs) || remainingMs <= 0) {
    return null;
  }
  const observeMaxAttempts = config.noWait ? 1 : config.maxAttempts;
  const observeTimeoutMs = Math.max(
    1,
    Math.min(config.timeoutMs, Math.ceil(remainingMs))
  );
  const initialDelayMs = Math.max(
    1,
    Math.min(config.initialDelayMs, observeTimeoutMs)
  );
  const maxDelayMs = Math.max(
    initialDelayMs,
    Math.min(config.maxDelayMs, observeTimeoutMs)
  );
  return {
    initialDelayMs,
    maxAttempts: observeMaxAttempts,
    maxDelayMs,
    provenancePredicateType: SLSA_PROVENANCE_PREDICATE_V1,
    timeoutMs: observeTimeoutMs,
  };
};

const deadlineExhaustedObservation = (
  publication: NpmPublication
): NpmObservationResult => ({
  attempts: 0,
  complete: false,
  packages: [],
  policy: null,
  provenanceVerification: "reference-only",
  publications: [publication],
  schemaVersion: 1,
  stopped: "deadline",
});

const invalidClockObservation = (
  publication: NpmPublication
): NpmObservationResult => ({
  attempts: 0,
  complete: false,
  packages: [],
  policy: null,
  provenanceVerification: "reference-only",
  publications: [publication],
  schemaVersion: 1,
  stopped: "invalid-input",
});

/**
 * Reconciles an authorized release against an optional GitHub Actions run and
 * the npm registry using `observeNpmPublications`.
 */
export const reconcileRelease = async (
  options: ReconcileReleaseOptions,
  io: ReleaseReconcileIO
): Promise<ReleaseReconcileDocument | ReleaseReconcileInputError> => {
  const validated = validateReconcileConfig(options);
  if (!validated.ok) {
    return validated.error;
  }
  const { config } = validated;
  const started = io.now();
  if (!Number.isFinite(started)) {
    return inputError("Clock returned a non-finite timestamp");
  }

  let highWater = started;
  let clockInvalid = false;
  const monotonicRunNow = () => {
    if (clockInvalid) {
      return Number.NaN;
    }
    const current = io.now();
    if (!Number.isFinite(current) || current < highWater) {
      clockInvalid = true;
      return Number.NaN;
    }
    highWater = current;
    return current;
  };
  const monotonicIo: ReleaseReconcileIO = { ...io, now: monotonicRunNow };

  let run: ReleaseRunObservation | null = null;
  if (
    config.runId !== undefined &&
    config.token !== undefined &&
    config.token.length > 0
  ) {
    const runInitialDelay = Math.max(
      1,
      Math.min(config.initialDelayMs, config.timeoutMs)
    );
    const runMaxDelay = Math.max(
      runInitialDelay,
      Math.min(config.maxDelayMs, config.timeoutMs)
    );
    run = await pollGitHubActionsRun(
      {
        initialDelayMs: runInitialDelay,
        maxAttempts: config.maxAttempts,
        maxDelayMs: runMaxDelay,
        noWait: config.noWait,
        repository: config.authorization.publisher.repository,
        runId: config.runId,
        timeoutMs: config.timeoutMs,
        token: config.token,
      },
      monotonicIo
    );
  }

  const afterRunNow = monotonicRunNow();
  let observation: NpmObservationResult;
  if (clockInvalid || run?.error === "invalid-input") {
    observation = invalidClockObservation(config.publication);
  } else {
    const policy = computeObservationPolicy(
      config,
      config.timeoutMs - (afterRunNow - started)
    );
    observation =
      policy === null
        ? deadlineExhaustedObservation(config.publication)
        : await observeNpmPublications([config.publication], policy, {
            now: monotonicRunNow,
            read: createNpmRegistryReader(config.registry, monotonicIo),
            sleep: io.sleep,
          });
    if (clockInvalid) {
      observation = invalidClockObservation(config.publication);
    }
  }
  const status = decideReleaseReconciliation(observation, run);
  return {
    digest: config.digest,
    kind: "forge-release-reconcile",
    observation,
    publication: config.publication,
    registry: config.registry,
    releaseId: config.authorization.releaseId,
    run,
    schemaVersion: 1,
    status,
  };
};

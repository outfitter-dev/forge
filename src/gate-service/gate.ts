import { isRecord } from "../github-response.ts";
import type { KnownCandidate } from "./candidate-landing.ts";
import {
  isCommitSha,
  parseExternalId,
  REEVALUATE,
  renderCheckRun,
  statusLatency,
} from "./check-run.ts";
import { readGateCommit } from "./gate-reading.ts";
import type { Decided, Reading } from "./gate-reading.ts";
import {
  appJwt,
  createCheckRun,
  installationToken,
  readMergeQueue,
} from "./github-app.ts";
import type { Fetch } from "./github-app.ts";
import { verifyGitHubSignature } from "./github-webhook.ts";
import { mergeCandidates } from "./merge-candidate.ts";
import { resolveRepositoryEnv } from "./repositories.ts";
import type { StatusPolicy } from "./status.ts";
import { sameVerdict } from "./verdict.ts";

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
  /** Retains revocation work when current queue eligibility becomes unsafe. */
  invalidateCandidates?: () => Promise<void>;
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

/** Waits between re-reads when the API lags a final-status webhook. */
export const LAGGED_STATUS_WAITS_MS = [1000, 2000, 4000] as const;

const LAGGING_REASONS = new Set(["no-trusted-status", "status-pending"]);

const policyFor = (env: GateEnv): StatusPolicy | null => {
  const creatorId = Number(env.BUILDKITE_STATUS_CREATOR_ID);
  return Number.isSafeInteger(creatorId) && creatorId > 0
    ? { context: env.BUILDKITE_STATUS_CONTEXT, creatorId }
    : null;
};

const mustRevokeCandidate = (decision: Decided): boolean =>
  decision.candidate === true &&
  !(
    decision.retiredCandidate === true &&
    decision.verdict.conclusion === "success"
  );

/**
 * Reads one commit's statuses and pull requests with the App's own token,
 * decides the gate, and posts the check run when the commit is still an
 * open pull request's head or a qualified live queue candidate. Payloads name the commit;
 * every fact comes from GitHub's API.
 */
export const evaluateCommit = async (
  deps: GateDeps,
  sha: string,
  options: EvaluateOptions = {}
): Promise<EvaluationResult> => {
  const { env } = deps;
  const policy = policyFor(env);
  if (policy === null) {
    return { outcome: "skipped", reason: "status-policy-not-configured" };
  }
  if (env.FORGE_HOLD_LABEL.trim() === "") {
    return { outcome: "skipped", reason: "hold-label-not-configured" };
  }
  if (!env.GITHUB_APP_PRIVATE_KEY || !env.GITHUB_APP_CLIENT_ID) {
    return { outcome: "skipped", reason: "github-app-not-configured" };
  }
  const jwt = await appJwt(
    env.GITHUB_APP_PRIVATE_KEY,
    env.GITHUB_APP_CLIENT_ID,
    deps.now()
  );
  const token = await installationToken(deps.fetch, jwt, env.FORGE_REPOSITORY);
  const read = (): Promise<Reading> => readGateCommit(deps, token, sha, policy);
  const write = (decided: Decided): Promise<number> =>
    createCheckRun(
      deps.fetch,
      token,
      env.FORGE_REPOSITORY,
      renderCheckRun({
        context: policy.context,
        holdLabel: env.FORGE_HOLD_LABEL,
        now: deps.now(),
        sha,
        status: decided.status,
        verdict: decided.verdict,
      })
    );
  const post = (decided: Decided): Promise<number> =>
    deps.publish === undefined
      ? write(decided)
      : deps.publish(sha, decided, write);
  // Each re-read waits for the one before it, so the reads are sequential.
  const readUntilFinal = async (
    reading: Reading,
    waits: readonly number[],
    retries: number
  ): Promise<{ reading: Reading; retries: number }> => {
    const [wait, ...rest] = waits;
    if (
      wait === undefined ||
      ("verdict" in reading
        ? reading.status.state !== "pending"
        : !LAGGING_REASONS.has(reading.reason))
    ) {
      return { reading, retries };
    }
    await deps.sleep(wait);
    return readUntilFinal(await read(), rest, retries + 1);
  };
  const settled = await readUntilFinal(
    await read(),
    options.awaitFinal === true ? LAGGED_STATUS_WAITS_MS : [],
    0
  );
  const first = settled.reading;
  const lagRetries = settled.retries;
  const retried = lagRetries > 0 ? { lagRetries } : {};
  if (!("verdict" in first)) {
    return { outcome: "skipped", reason: first.reason, ...retried };
  }
  let checkRunId = await post(first);
  const latencyMs = statusLatency(first.status, deps.now()) ?? -1;
  // Another evaluation of this commit may have read older state and posted
  // after us. Reading again after our own write and correcting a changed
  // verdict means whichever write lands last is followed by a fresh read.
  let second: Reading;
  try {
    second = await read();
  } catch (error) {
    // A candidate may disappear or become unreadable between the decision
    // and the write. Replace its success with a failure after that read.
    const invalidate = mustRevokeCandidate(first);
    if (invalidate) {
      checkRunId = await post({
        ...first,
        candidateReconciliation: true,
        verdict: { blockers: ["candidate-invalid"], conclusion: "failure" },
      });
    }
    return {
      checkRunId,
      corrected: invalidate,
      latencyMs,
      outcome: "reported",
      recheckError: error instanceof Error ? error.message : String(error),
      ...retried,
    };
  }
  if (
    first.candidate === true &&
    (!("verdict" in second) ||
      second.candidatePullHead !== first.candidatePullHead)
  ) {
    second = {
      ...first,
      verdict: { blockers: ["candidate-invalid"], conclusion: "failure" },
    };
  }
  const corrected =
    "verdict" in second &&
    (!sameVerdict(first.verdict, second.verdict) ||
      first.retiredCandidate !== second.retiredCandidate);
  if (corrected && "verdict" in second) {
    checkRunId = await post(second);
  }
  return {
    checkRunId,
    corrected,
    latencyMs,
    outcome: "reported",
    ...retried,
  };
};

const evaluateAndLog = async (
  deps: GateDeps,
  source: string,
  sha: string,
  options: EvaluateOptions
): Promise<void> => {
  const started = deps.now();
  try {
    const result = await evaluateCommit(deps, sha, options);
    deps.log({
      ...result,
      event: "gate.evaluated",
      repository: deps.env.FORGE_REPOSITORY,
      sha,
      source,
      workMs: deps.now() - started,
    });
  } catch (error) {
    deps.log({
      error: error instanceof Error ? error.message : String(error),
      event: "gate.failed",
      repository: deps.env.FORGE_REPOSITORY,
      sha,
      source,
    });
  }
};

/** Queue API failures leave the ordinary PR evaluation independent. */
const refreshQueuedPull = async (
  deps: GateDeps,
  subject: { pullNumber: number } | { pullHead: string }
): Promise<void> => {
  const { env } = deps;
  if (!env.GITHUB_APP_PRIVATE_KEY || !env.GITHUB_APP_CLIENT_ID) {
    return;
  }
  try {
    const jwt = await appJwt(
      env.GITHUB_APP_PRIVATE_KEY,
      env.GITHUB_APP_CLIENT_ID,
      deps.now()
    );
    const token = await installationToken(
      deps.fetch,
      jwt,
      env.FORGE_REPOSITORY
    );
    const queue = await readMergeQueue(deps.fetch, token, env.FORGE_REPOSITORY);
    const candidates = mergeCandidates(
      queue.repository,
      env.FORGE_REPOSITORY,
      queue.policy
    );
    await Promise.all(
      candidates
        .filter((entry) =>
          "pullNumber" in subject
            ? entry.pull.number === subject.pullNumber
            : entry.pullSha === subject.pullHead
        )
        .map((candidate) =>
          evaluateAndLog(
            deps,
            "github:queued-pull-request-refresh",
            candidate.sha,
            {}
          )
        )
    );
  } catch (error) {
    deps.log({
      error: error instanceof Error ? error.message : String(error),
      event: "gate.queue-refresh-failed",
      ...subject,
    });
  }
};

const accepted = (
  deps: GateDeps,
  source: string,
  sha: string,
  options: EvaluateOptions = {}
): Promise<Response> => {
  if (deps.dispatch !== undefined) {
    return deps
      .dispatch({
        options,
        repository: deps.env.FORGE_REPOSITORY,
        sha,
        source,
      })
      .then(() => Response.json({ accepted: true }, { status: 202 }));
  }
  const work = async () => {
    await evaluateAndLog(deps, source, sha, options);
    // Let a final-status evaluation settle API lag before reading its
    // source PR checks for a candidate refresh.
    if (options.refreshPull !== undefined) {
      await refreshQueuedPull(deps, { pullNumber: options.refreshPull });
    }
    if (options.refreshHead === true) {
      await refreshQueuedPull(deps, { pullHead: sha });
    }
  };
  deps.waitUntil(work());
  return Promise.resolve(Response.json({ accepted: true }, { status: 202 }));
};

const ignored = (detail: Record<string, unknown>): Response =>
  Response.json({ ...detail, ignored: true }, { status: 202 });

const FINAL_STATES = new Set(["error", "failure", "success"]);

/** A finished status in the gate context wakes an evaluation of its commit. */
const handleStatus = (
  payload: Record<string, unknown>,
  deps: GateDeps
): Response | Promise<Response> => {
  const { context, sha, state } = payload;
  const wanted =
    context === deps.env.BUILDKITE_STATUS_CONTEXT &&
    typeof state === "string" &&
    (FINAL_STATES.has(state) || state === "pending");
  return wanted && isCommitSha(sha)
    ? accepted(deps, `github:status.${String(state)}`, sha, {
        awaitFinal: state !== "pending",
        refreshHead: true,
      })
    : ignored({ context, event: "status" });
};

/** Re-run and the Re-evaluate button read the same commit again. */
const handleCheckRun = (
  payload: Record<string, unknown>,
  deps: GateDeps
): Response | Promise<Response> => {
  const { action } = payload;
  const requested = isRecord(payload.requested_action)
    ? payload.requested_action.identifier
    : null;
  const wanted =
    action === "rerequested" ||
    (action === "requested_action" && requested === REEVALUATE);
  const sha = isRecord(payload.check_run)
    ? parseExternalId(payload.check_run.external_id)
    : null;
  return wanted && sha !== null
    ? accepted(deps, `github:check_run.${String(action)}`, sha)
    : ignored({ action, event: "check_run" });
};

const PULL_REQUEST_ACTIONS = new Set([
  "converted_to_draft",
  "labeled",
  "ready_for_review",
  "reopened",
  "unlabeled",
  "synchronize",
  "closed",
  "enqueued",
  "dequeued",
]);

const REVIEW_COMMENT_ACTIONS = new Set(["created", "deleted"]);

const isAllowedPullRequestAction = (
  event: string,
  action: unknown
): action is string => {
  if (typeof action !== "string") {
    return false;
  }
  if (event === "pull_request") {
    return PULL_REQUEST_ACTIONS.has(action);
  }
  if (event === "pull_request_review_comment") {
    return REVIEW_COMMENT_ACTIONS.has(action);
  }
  return true;
};

/** Draft, hold and review changes re-decide the pull request's current head. */
const handlePullRequest = (
  payload: Record<string, unknown>,
  deps: GateDeps,
  event = "pull_request"
): Response | Promise<Response> => {
  const { action } = payload;
  const sha =
    isRecord(payload.pull_request) && isRecord(payload.pull_request.head)
      ? payload.pull_request.head.sha
      : null;
  return isAllowedPullRequestAction(event, action) && isCommitSha(sha)
    ? accepted(
        deps,
        `github:${event}.${action}`,
        sha,
        isRecord(payload.pull_request) &&
          typeof payload.pull_request.number === "number"
          ? {
              refreshPull: payload.pull_request.number,
              ...(action === "enqueued" || action === "dequeued"
                ? { refreshAll: true }
                : {}),
            }
          : {}
      )
    : ignored({ action, event });
};

const handleGitHub = async (
  request: Request,
  deps: GateDeps
): Promise<Response> => {
  const body = await request.arrayBuffer();
  const signed = await verifyGitHubSignature(
    deps.env.GITHUB_WEBHOOK_SECRET,
    body,
    request.headers.get("x-hub-signature-256")
  );
  if (!signed) {
    return Response.json(
      { error: "signature did not verify" },
      { status: 401 }
    );
  }
  let payload: unknown = null;
  try {
    payload = JSON.parse(new TextDecoder().decode(body));
  } catch {
    return Response.json({ error: "invalid payload" }, { status: 400 });
  }
  const event = request.headers.get("x-github-event");
  if (!isRecord(payload)) {
    return ignored({ event });
  }
  const repositoryName =
    isRecord(payload.repository) &&
    typeof payload.repository.full_name === "string"
      ? payload.repository.full_name
      : null;
  const scopedEnv =
    repositoryName === null
      ? null
      : resolveRepositoryEnv(deps.env, repositoryName);
  if (scopedEnv === null) {
    return ignored({ event, reason: "repository-not-configured" });
  }
  const scopedDeps =
    scopedEnv === deps.env ? deps : { ...deps, env: scopedEnv };
  if (event === "status") {
    return handleStatus(payload, scopedDeps);
  }
  if (event === "check_run") {
    return handleCheckRun(payload, scopedDeps);
  }
  if (event === "pull_request") {
    return handlePullRequest(payload, scopedDeps);
  }
  if (
    event === "push" &&
    payload.ref === "refs/heads/main" &&
    isCommitSha(payload.after)
  ) {
    return accepted(scopedDeps, "github:push.main", payload.after, {
      refreshAll: true,
    });
  }
  if (
    event === "pull_request_review" ||
    event === "pull_request_review_comment" ||
    event === "pull_request_review_thread"
  ) {
    // Review events carry the PR as well. Its head and any queue candidate
    // are re-read regardless of the review payload's claimed disposition.
    return handlePullRequest(payload, scopedDeps, event);
  }
  return ignored({ event });
};

export const handleRequest = (
  request: Request,
  deps: GateDeps
): Promise<Response> | Response => {
  const url = new URL(request.url);
  if (request.method === "POST" && url.pathname === "/webhooks/github") {
    return handleGitHub(request, deps);
  }
  if (request.method === "GET" && url.pathname === "/") {
    return new Response("Forge gate\n");
  }
  return new Response("not found\n", { status: 404 });
};

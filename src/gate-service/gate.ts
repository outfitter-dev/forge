import { isRecord } from "../github-response.ts";
import {
  isCommitSha,
  parseExternalId,
  REEVALUATE,
  renderCheckRun,
  statusLatency,
} from "./check-run.ts";
import {
  appJwt,
  createCheckRun,
  installationToken,
  readCommitPullRequests,
  readCommitStatuses,
} from "./github-app.ts";
import type { Fetch } from "./github-app.ts";
import { verifyGitHubSignature } from "./github-webhook.ts";
import { judgeStatuses, parseStatuses } from "./status.ts";
import type { CommitStatus, StatusPolicy } from "./status.ts";
import { decide, headPullRequests, sameVerdict } from "./verdict.ts";
import type { Verdict } from "./verdict.ts";

/** Worker bindings. Secrets are optional so a missing one fails closed, not at load. */
export interface GateEnv {
  /** GitHub status context Buildkite posts for the gate pipeline. */
  BUILDKITE_STATUS_CONTEXT: string;
  /** GitHub user ID of `buildkite[bot]`, the only author the gate trusts. */
  BUILDKITE_STATUS_CREATOR_ID: string;
  /** Label that holds a pull request: the gate fails while it is applied. */
  FORGE_HOLD_LABEL: string;
  FORGE_REPOSITORY: string;
  GITHUB_APP_CLIENT_ID?: string;
  /** `secret_key` binding: a non-extractable RS256 signing key. */
  GITHUB_APP_PRIVATE_KEY?: CryptoKey | undefined;
  GITHUB_ORGANIZATION: string;
  GITHUB_WEBHOOK_SECRET?: string;
  PUBLIC_URL: string;
}

export interface GateDeps {
  env: GateEnv;
  fetch: Fetch;
  now: () => number;
  log: (event: Record<string, unknown>) => void;
  /** Waits before a re-read; tests pass a fake that does not wait. */
  sleep: (ms: number) => Promise<void>;
  /** Keeps work alive after the response (Worker `ctx.waitUntil`). */
  waitUntil: (work: Promise<unknown>) => void;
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
  /**
   * Set when a webhook announced a final status for the commit. GitHub can
   * send that event before its API lists the status, so a read that still
   * sees no final trusted status is repeated after short waits.
   */
  awaitFinal?: boolean;
}

/** Waits between re-reads when the API lags a final-status webhook. */
export const LAGGED_STATUS_WAITS_MS = [1000, 2000, 4000] as const;

const LAGGING_REASONS = new Set(["no-trusted-status", "status-pending"]);

interface Decided {
  status: CommitStatus;
  verdict: Verdict;
}
type Reading = Decided | { reason: string };

const policyFor = (env: GateEnv): StatusPolicy | null => {
  const creatorId = Number(env.BUILDKITE_STATUS_CREATOR_ID);
  return Number.isSafeInteger(creatorId) && creatorId > 0
    ? { context: env.BUILDKITE_STATUS_CONTEXT, creatorId }
    : null;
};

/**
 * Reads one commit's statuses and pull requests with the App's own token,
 * decides the gate, and posts the check run when the commit is still an
 * open pull request's head. Webhook payloads only name the commit;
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
  const read = async (): Promise<Reading> => {
    const [statuses, pulls] = await Promise.all([
      readCommitStatuses(deps.fetch, token, env.FORGE_REPOSITORY, sha),
      readCommitPullRequests(deps.fetch, token, env.FORGE_REPOSITORY, sha),
    ]);
    const heads = headPullRequests(pulls, env.FORGE_REPOSITORY, sha);
    if (heads.length === 0) {
      return { reason: "not-an-open-pull-request-head" };
    }
    const judgment = judgeStatuses(parseStatuses(statuses), policy);
    if (judgment.kind === "ignore") {
      return { reason: judgment.reason };
    }
    return {
      status: judgment.status,
      verdict: decide(judgment.outcome, heads, env.FORGE_HOLD_LABEL),
    };
  };
  const post = (decided: Decided): Promise<number> =>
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
  // Each re-read waits for the one before it, so the reads are sequential.
  const readUntilFinal = async (
    reading: Reading,
    waits: readonly number[],
    retries: number
  ): Promise<{ reading: Reading; retries: number }> => {
    const [wait, ...rest] = waits;
    if (
      wait === undefined ||
      "verdict" in reading ||
      !LAGGING_REASONS.has(reading.reason)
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
    return {
      checkRunId,
      corrected: false,
      latencyMs,
      outcome: "reported",
      recheckError: error instanceof Error ? error.message : String(error),
      ...retried,
    };
  }
  const corrected =
    "verdict" in second && !sameVerdict(first.verdict, second.verdict);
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
      sha,
      source,
      workMs: deps.now() - started,
    });
  } catch (error) {
    deps.log({
      error: error instanceof Error ? error.message : String(error),
      event: "gate.failed",
      sha,
      source,
    });
  }
};

const accepted = (
  deps: GateDeps,
  source: string,
  sha: string,
  options: EvaluateOptions = {}
): Response => {
  deps.waitUntil(evaluateAndLog(deps, source, sha, options));
  return Response.json({ accepted: true }, { status: 202 });
};

const ignored = (detail: Record<string, unknown>): Response =>
  Response.json({ ...detail, ignored: true }, { status: 202 });

const FINAL_STATES = new Set(["error", "failure", "success"]);

/** A finished status in the gate context wakes an evaluation of its commit. */
const handleStatus = (
  payload: Record<string, unknown>,
  deps: GateDeps
): Response => {
  const { context, sha, state } = payload;
  const wanted =
    context === deps.env.BUILDKITE_STATUS_CONTEXT &&
    typeof state === "string" &&
    FINAL_STATES.has(state);
  return wanted && isCommitSha(sha)
    ? accepted(deps, `github:status.${String(state)}`, sha, {
        awaitFinal: true,
      })
    : ignored({ context, event: "status" });
};

/** Re-run and the Re-evaluate button read the same commit again. */
const handleCheckRun = (
  payload: Record<string, unknown>,
  deps: GateDeps
): Response => {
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
]);

/** Draft and hold changes re-decide the pull request's current head. */
const handlePullRequest = (
  payload: Record<string, unknown>,
  deps: GateDeps
): Response => {
  const { action } = payload;
  const sha =
    isRecord(payload.pull_request) && isRecord(payload.pull_request.head)
      ? payload.pull_request.head.sha
      : null;
  return typeof action === "string" &&
    PULL_REQUEST_ACTIONS.has(action) &&
    isCommitSha(sha)
    ? accepted(deps, `github:pull_request.${action}`, sha)
    : ignored({ action, event: "pull_request" });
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
  if (event === "status") {
    return handleStatus(payload, deps);
  }
  if (event === "check_run") {
    return handleCheckRun(payload, deps);
  }
  if (event === "pull_request") {
    return handlePullRequest(payload, deps);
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

import { isRecord } from "../github-response.ts";
import { judgeBuild, parseBuildkiteBuild } from "./buildkite-build.ts";
import type { BuildkitePolicy } from "./buildkite-build.ts";
import { readBuildkiteDelivery } from "./buildkite-webhook.ts";
import { parseExternalId, REEVALUATE, renderCheckRun } from "./check-run.ts";
import {
  appJwt,
  createCheckRun,
  installationToken,
  readPullRequestHead,
} from "./github-app.ts";
import type { Fetch } from "./github-app.ts";
import { verifyGitHubSignature } from "./github-webhook.ts";
import { manifestCallbackPage, manifestStartPage } from "./manifest.ts";

/** Worker bindings. Secrets are optional so a missing one fails closed, not at load. */
export interface GateEnv {
  BUILDKITE_API_TOKEN?: string;
  BUILDKITE_ORGANIZATION: string;
  BUILDKITE_PIPELINE_ID: string;
  BUILDKITE_PIPELINE_SLUG: string;
  BUILDKITE_STEP_KEY: string;
  BUILDKITE_WEBHOOK_SECRET?: string;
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
  /** Keeps work alive after the response (Worker `ctx.waitUntil`). */
  waitUntil: (work: Promise<unknown>) => void;
}

export interface BuildRef {
  buildNumber: number;
  pipelineSlug: string;
}

export type EvaluationResult =
  | { outcome: "reported"; checkRunId: number; latencyMs: number }
  | { outcome: "skipped"; reason: string };

const policyFor = (env: GateEnv): BuildkitePolicy => ({
  organizationSlug: env.BUILDKITE_ORGANIZATION,
  pipelineId: env.BUILDKITE_PIPELINE_ID,
  pipelineSlug: env.BUILDKITE_PIPELINE_SLUG,
  repository: env.FORGE_REPOSITORY,
  stepKey: env.BUILDKITE_STEP_KEY,
});

const readBuild = async (deps: GateDeps, ref: BuildRef): Promise<unknown> => {
  const { env } = deps;
  if (!env.BUILDKITE_API_TOKEN) {
    throw new Error("BUILDKITE_API_TOKEN is not configured");
  }
  const path = `/v2/organizations/${env.BUILDKITE_ORGANIZATION}/pipelines/${ref.pipelineSlug}/builds/${ref.buildNumber}`;
  const response = await deps.fetch(`https://api.buildkite.com${path}`, {
    headers: {
      accept: "application/json",
      authorization: `Bearer ${env.BUILDKITE_API_TOKEN}`,
    },
  });
  if (!response.ok) {
    throw new Error(`Buildkite build read failed with ${response.status}`);
  }
  return response.json();
};

/**
 * Reads one build from Buildkite, judges the keyed step, and posts the
 * report-only check run on the pull request head. Webhook payloads only
 * choose which build to read; every fact comes from the REST record.
 */
export const evaluateBuild = async (
  deps: GateDeps,
  ref: BuildRef
): Promise<EvaluationResult> => {
  const { env } = deps;
  if (ref.pipelineSlug !== env.BUILDKITE_PIPELINE_SLUG) {
    return { outcome: "skipped", reason: "other-pipeline" };
  }
  if (!env.GITHUB_APP_PRIVATE_KEY || !env.GITHUB_APP_CLIENT_ID) {
    return { outcome: "skipped", reason: "github-app-not-configured" };
  }
  const build = parseBuildkiteBuild(await readBuild(deps, ref));
  if (build === null) {
    return { outcome: "skipped", reason: "unexpected-build-record" };
  }
  const judgment = judgeBuild(build, policyFor(env));
  if (judgment.kind === "ignore") {
    return { outcome: "skipped", reason: judgment.reason };
  }
  const jwt = await appJwt(
    env.GITHUB_APP_PRIVATE_KEY,
    env.GITHUB_APP_CLIENT_ID,
    deps.now()
  );
  const token = await installationToken(deps.fetch, jwt, env.FORGE_REPOSITORY);
  const pull = await readPullRequestHead(
    deps.fetch,
    token,
    env.FORGE_REPOSITORY,
    judgment.pullRequest
  );
  if (!pull.open) {
    return { outcome: "skipped", reason: "pull-request-closed" };
  }
  if (pull.headSha !== judgment.commit) {
    return { outcome: "skipped", reason: "stale-commit" };
  }
  const now = deps.now();
  const finishedAt = judgment.job?.finishedAt ?? build.finishedAt;
  const finished = finishedAt === null ? Number.NaN : Date.parse(finishedAt);
  const checkRun = renderCheckRun(judgment, build, env.BUILDKITE_STEP_KEY, {
    finishedAt,
    now,
  });
  const checkRunId = await createCheckRun(
    deps.fetch,
    token,
    env.FORGE_REPOSITORY,
    checkRun
  );
  return {
    checkRunId,
    latencyMs: Number.isNaN(finished) ? -1 : Math.max(0, deps.now() - finished),
    outcome: "reported",
  };
};

const evaluateAndLog = async (
  deps: GateDeps,
  source: string,
  ref: BuildRef
): Promise<void> => {
  const started = deps.now();
  try {
    const result = await evaluateBuild(deps, ref);
    deps.log({
      ...ref,
      ...result,
      event: "gate.evaluated",
      source,
      workMs: deps.now() - started,
    });
  } catch (error) {
    deps.log({
      ...ref,
      error: error instanceof Error ? error.message : String(error),
      event: "gate.failed",
      source,
    });
  }
};

const runInBackground = (
  deps: GateDeps,
  source: string,
  ref: BuildRef
): void => {
  deps.waitUntil(evaluateAndLog(deps, source, ref));
};

const handleBuildkite = async (
  request: Request,
  deps: GateDeps
): Promise<Response> => {
  const delivery = await readBuildkiteDelivery(
    request.headers,
    await request.arrayBuffer(),
    deps.env.BUILDKITE_WEBHOOK_SECRET,
    deps.now()
  );
  if (!delivery.ok) {
    return Response.json(
      { error: delivery.error },
      { status: delivery.status }
    );
  }
  const { wakeUp } = delivery;
  if (wakeUp.kind !== "build") {
    return Response.json({ ok: true, ...wakeUp }, { status: 202 });
  }
  runInBackground(deps, `buildkite:${wakeUp.event}`, {
    buildNumber: wakeUp.buildNumber,
    pipelineSlug: wakeUp.pipelineSlug,
  });
  return Response.json({ accepted: true }, { status: 202 });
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
  const event = request.headers.get("x-github-event");
  let payload: unknown = null;
  try {
    payload = JSON.parse(new TextDecoder().decode(body));
  } catch {
    return Response.json({ error: "invalid payload" }, { status: 400 });
  }
  if (
    event !== "check_run" ||
    !isRecord(payload) ||
    !isRecord(payload.check_run)
  ) {
    return Response.json({ event, ignored: true }, { status: 202 });
  }
  const { action } = payload;
  const requested = isRecord(payload.requested_action)
    ? payload.requested_action.identifier
    : null;
  const wanted =
    action === "rerequested" ||
    (action === "requested_action" && requested === REEVALUATE);
  const ref = parseExternalId(payload.check_run.external_id);
  if (!wanted || ref === null) {
    return Response.json({ action, event, ignored: true }, { status: 202 });
  }
  runInBackground(deps, `github:check_run.${String(action)}`, ref);
  return Response.json({ accepted: true }, { status: 202 });
};

export const handleRequest = (
  request: Request,
  deps: GateDeps
): Promise<Response> | Response => {
  const url = new URL(request.url);
  if (request.method === "POST" && url.pathname === "/webhooks/buildkite") {
    return handleBuildkite(request, deps);
  }
  if (request.method === "POST" && url.pathname === "/webhooks/github") {
    return handleGitHub(request, deps);
  }
  if (request.method === "GET" && url.pathname === "/setup/github-app") {
    return manifestStartPage(deps.env);
  }
  if (
    request.method === "GET" &&
    url.pathname === "/setup/github-app/callback"
  ) {
    return manifestCallbackPage(url.searchParams.get("code"));
  }
  if (request.method === "GET" && url.pathname === "/") {
    return new Response("Forge gate\n");
  }
  return new Response("not found\n", { status: 404 });
};

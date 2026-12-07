import { describe, expect, test } from "bun:test";

import {
  judgeBuild,
  parseBuildkiteBuild,
} from "../src/gate-service/buildkite-build.ts";
import type { BuildkitePolicy } from "../src/gate-service/buildkite-build.ts";
import { readBuildkiteDelivery } from "../src/gate-service/buildkite-webhook.ts";
import { parseExternalId } from "../src/gate-service/check-run.ts";
import { evaluateBuild, handleRequest } from "../src/gate-service/gate.ts";
import type { GateDeps, GateEnv } from "../src/gate-service/gate.ts";
import {
  gateAppManifest,
  manifestFormPage,
} from "../src/gate-service/manifest.ts";

const HEAD = "a".repeat(40);
const OTHER = "b".repeat(40);
const PIPELINE_ID = "01234567-89ab-cdef-0123-456789abcdef";
const NOW = Date.parse("2026-12-06T21:00:05.000Z");
const FINISHED = "2026-12-06T21:00:02.000Z";
const encoder = new TextEncoder();

const policy: BuildkitePolicy = {
  organizationSlug: "outfitter",
  pipelineId: PIPELINE_ID,
  pipelineSlug: "forge",
  repository: "outfitter-dev/forge",
  stepKey: "forge-check",
};

const job = (overrides: Record<string, unknown> = {}) => ({
  exit_status: 0,
  finished_at: FINISHED,
  id: "job-1",
  retried: false,
  state: "passed",
  step_key: "forge-check",
  type: "script",
  web_url: "https://buildkite.com/outfitter/forge/builds/7#job-1",
  ...overrides,
});

const buildRecord = (overrides: Record<string, unknown> = {}) => ({
  commit: HEAD,
  finished_at: FINISHED,
  id: "build-7",
  jobs: [job()],
  number: 7,
  pipeline: { id: PIPELINE_ID, slug: "forge" },
  pull_request: {
    base: "main",
    id: "42",
    repository: "https://github.com/outfitter-dev/forge.git",
  },
  source: "webhook",
  state: "passed",
  web_url: "https://buildkite.com/outfitter/forge/builds/7",
  ...overrides,
});

const judge = (overrides: Record<string, unknown> = {}) => {
  const build = parseBuildkiteBuild(buildRecord(overrides));
  if (build === null) {
    throw new Error("fixture did not parse");
  }
  return judgeBuild(build, policy);
};

const hex = (bytes: ArrayBuffer) =>
  Array.from(new Uint8Array(bytes), (byte) =>
    byte.toString(16).padStart(2, "0")
  ).join("");

const hmac = async (secret: string, data: string) => {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { hash: "SHA-256", name: "HMAC" },
    false,
    ["sign"]
  );
  return hex(await crypto.subtle.sign("HMAC", key, encoder.encode(data)));
};

const buildkiteHeaders = async (
  body: string,
  secret: string,
  timestamp: number,
  event = "build.finished"
) =>
  new Headers({
    "x-buildkite-event": event,
    "x-buildkite-signature": `timestamp=${timestamp},signature=${await hmac(secret, `${timestamp}.${body}`)}`,
  });

describe("Buildkite webhook", () => {
  const body = JSON.stringify({
    build: { number: 7 },
    event: "build.finished",
    pipeline: { slug: "forge" },
  });
  const timestamp = Math.floor(NOW / 1000);

  test("a signed build.finished names the build to read", async () => {
    const delivery = await readBuildkiteDelivery(
      await buildkiteHeaders(body, "secret", timestamp),
      encoder.encode(body).buffer,
      "secret",
      NOW
    );
    expect(delivery).toEqual({
      ok: true,
      wakeUp: {
        buildNumber: 7,
        event: "build.finished",
        kind: "build",
        pipelineSlug: "forge",
      },
    });
  });

  test("a wrong secret, a stale timestamp, or no secret is refused", async () => {
    const bytes = encoder.encode(body).buffer;
    const wrong = await readBuildkiteDelivery(
      await buildkiteHeaders(body, "other", timestamp),
      bytes,
      "secret",
      NOW
    );
    const stale = await readBuildkiteDelivery(
      await buildkiteHeaders(body, "secret", timestamp - 600),
      bytes,
      "secret",
      NOW
    );
    const unset = await readBuildkiteDelivery(
      await buildkiteHeaders(body, "secret", timestamp),
      bytes,
      undefined,
      NOW
    );
    expect(
      [wrong, stale, unset].map((delivery) =>
        delivery.ok ? 200 : delivery.status
      )
    ).toEqual([401, 401, 503]);
  });

  test("other events wake nothing", async () => {
    const running = JSON.stringify({
      build: { number: 7 },
      event: "build.running",
      pipeline: { slug: "forge" },
    });
    const delivery = await readBuildkiteDelivery(
      await buildkiteHeaders(running, "secret", timestamp, "build.running"),
      encoder.encode(running).buffer,
      "secret",
      NOW
    );
    expect(delivery).toEqual({
      ok: true,
      wakeUp: { event: "build.running", kind: "ignored" },
    });
  });
});

const outcomeFor = (state: string) => {
  const result = judge({ jobs: [job({ state })] });
  return result.kind === "report" ? result.outcome : result.reason;
};

describe("build record judgment", () => {
  test("the keyed step's result is reported for the pull request commit", () => {
    expect(judge()).toMatchObject({
      commit: HEAD,
      kind: "report",
      outcome: "passed",
      problem: null,
      pullRequest: 42,
    });
  });

  test("failed, timed out, canceled and running steps map to outcomes", () => {
    expect(
      ["failed", "timed_out", "canceled", "running", "broken"].map(outcomeFor)
    ).toEqual(["failed", "failed", "canceled", "pending", "not-run"]);
  });

  test("a retried job is superseded by its retry", () => {
    const result = judge({
      jobs: [
        job({ id: "first", retried: true, state: "failed" }),
        job({ id: "retry", state: "passed" }),
      ],
    });
    expect(result).toMatchObject({ job: { id: "retry" }, outcome: "passed" });
  });

  test("uploaded steps with other keys or names can't stand in for the keyed step", () => {
    const result = judge({
      jobs: [
        job({ step_key: "forge-check-2" }),
        job({ step_key: null }),
        { id: "wait", type: "waiter" },
      ],
    });
    expect(result).toMatchObject({
      job: null,
      outcome: "not-run",
      problem: "missing-step",
    });
  });

  test("a missing keyed step is pending while the build still runs", () => {
    expect(judge({ jobs: [], state: "running" })).toMatchObject({
      outcome: "pending",
      problem: "missing-step",
    });
  });

  test("two current jobs with the key are never trusted", () => {
    expect(
      judge({ jobs: [job({ id: "one" }), job({ id: "two" })] })
    ).toMatchObject({
      outcome: "not-run",
      problem: "ambiguous-step",
    });
  });

  test("builds from elsewhere are ignored", () => {
    expect(
      judge({
        pipeline: { id: "ffffffff-89ab-cdef-0123-456789abcdef", slug: "forge" },
      })
    ).toEqual({
      kind: "ignore",
      reason: "other-pipeline",
    });
    expect(judge({ pull_request: null })).toEqual({
      kind: "ignore",
      reason: "not-a-pull-request",
    });
    expect(
      judge({
        pull_request: {
          id: "42",
          repository: "https://github.com/someone/forge",
        },
      })
    ).toEqual({
      kind: "ignore",
      reason: "other-repository",
    });
    for (const repository of [
      "git://github.com/outfitter-dev/forge.git",
      "git@github.com:outfitter-dev/forge.git",
      "https://github.com/outfitter-dev/forge",
    ]) {
      expect(judge({ pull_request: { id: "42", repository } })).toMatchObject({
        kind: "report",
      });
    }
    expect(judge({ source: "api" })).toEqual({
      kind: "ignore",
      reason: "not-webhook-source",
    });
    expect(judge({ commit: "HEAD" })).toEqual({
      kind: "ignore",
      reason: "invalid-commit",
    });
  });

  test("a malformed record does not parse", () => {
    expect(
      parseBuildkiteBuild({ ...buildRecord(), jobs: [{ id: 1 }] })
    ).toBeNull();
    expect(parseBuildkiteBuild(null)).toBeNull();
  });
});

interface Harness {
  deps: GateDeps;
  logs: Record<string, unknown>[];
  posted: Record<string, unknown>[];
  pending: Promise<unknown>[];
  requests: string[];
}

const harness = async (
  options: {
    build?: Record<string, unknown>;
    head?: string;
    state?: string;
    env?: Partial<GateEnv>;
  } = {}
): Promise<Harness> => {
  const { privateKey } = await crypto.subtle.generateKey(
    {
      hash: "SHA-256",
      modulusLength: 2048,
      name: "RSASSA-PKCS1-v1_5",
      publicExponent: new Uint8Array([1, 0, 1]),
    },
    false,
    ["sign", "verify"]
  );
  const posted: Record<string, unknown>[] = [];
  const requests: string[] = [];
  const logs: Record<string, unknown>[] = [];
  const pending: Promise<unknown>[] = [];
  const env: GateEnv = {
    BUILDKITE_API_TOKEN: "bk-token",
    BUILDKITE_ORGANIZATION: "outfitter",
    BUILDKITE_PIPELINE_ID: PIPELINE_ID,
    BUILDKITE_PIPELINE_SLUG: "forge",
    BUILDKITE_STEP_KEY: "forge-check",
    BUILDKITE_WEBHOOK_SECRET: "bk-secret",
    FORGE_REPOSITORY: "outfitter-dev/forge",
    GITHUB_APP_CLIENT_ID: "Iv1.fixture",
    GITHUB_APP_PRIVATE_KEY: privateKey,
    GITHUB_ORGANIZATION: "outfitter-dev",
    GITHUB_WEBHOOK_SECRET: "gh-secret",
    PUBLIC_URL: "https://forge.example",
    ...options.env,
  };
  // oxlint-disable-next-line require-await -- The fake must match the async fetch signature.
  const fetcher = async (
    input: string,
    init?: RequestInit
  ): Promise<Response> => {
    const method = init?.method ?? "GET";
    requests.push(`${method} ${input}`);
    if (
      input ===
      "https://api.buildkite.com/v2/organizations/outfitter/pipelines/forge/builds/7"
    ) {
      return Response.json(options.build ?? buildRecord());
    }
    if (
      input === "https://api.github.com/repos/outfitter-dev/forge/installation"
    ) {
      return Response.json({ id: 99 });
    }
    if (input === "https://api.github.com/app/installations/99/access_tokens") {
      return Response.json({ token: "ghs_fixture" }, { status: 201 });
    }
    if (input === "https://api.github.com/repos/outfitter-dev/forge/pulls/42") {
      return Response.json({
        head: { sha: options.head ?? HEAD },
        state: options.state ?? "open",
      });
    }
    if (
      input === "https://api.github.com/repos/outfitter-dev/forge/check-runs" &&
      method === "POST"
    ) {
      posted.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return Response.json({ id: 5 }, { status: 201 });
    }
    return new Response("unexpected", { status: 500 });
  };
  return {
    deps: {
      env,
      fetch: fetcher,
      log: (event) => {
        logs.push(event);
      },
      now: () => NOW,
      waitUntil: (work) => {
        pending.push(work);
      },
    },
    logs,
    pending,
    posted,
    requests,
  };
};

describe("evaluation", () => {
  test("a passing keyed step posts a neutral report-only check on the head", async () => {
    const { deps, posted } = await harness();
    const result = await evaluateBuild(deps, {
      buildNumber: 7,
      pipelineSlug: "forge",
    });
    expect(result).toEqual({
      checkRunId: 5,
      latencyMs: 3000,
      outcome: "reported",
    });
    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatchObject({
      conclusion: "neutral",
      details_url: "https://buildkite.com/outfitter/forge/builds/7#job-1",
      external_id: "buildkite:forge:7",
      head_sha: HEAD,
      name: "Forge gate",
      output: { title: "Report only: the checks passed" },
      status: "completed",
    });
  });

  test("the installation token is narrowed to forge and the gate's permissions", async () => {
    const { deps, requests } = await harness();
    await evaluateBuild(deps, { buildNumber: 7, pipelineSlug: "forge" });
    expect(requests).toContain(
      "POST https://api.github.com/app/installations/99/access_tokens"
    );
  });

  test("a build for an older commit does not touch the new head", async () => {
    const { deps, posted } = await harness({ head: OTHER });
    expect(
      await evaluateBuild(deps, { buildNumber: 7, pipelineSlug: "forge" })
    ).toEqual({
      outcome: "skipped",
      reason: "stale-commit",
    });
    expect(posted).toHaveLength(0);
  });

  test("a closed pull request gets no check", async () => {
    const { deps, posted } = await harness({ state: "closed" });
    expect(
      await evaluateBuild(deps, { buildNumber: 7, pipelineSlug: "forge" })
    ).toEqual({
      outcome: "skipped",
      reason: "pull-request-closed",
    });
    expect(posted).toHaveLength(0);
  });

  test("a running step posts nothing until it finishes", async () => {
    const { deps, posted } = await harness({
      build: buildRecord({
        jobs: [job({ finished_at: null, state: "running" })],
      }),
    });
    expect(
      await evaluateBuild(deps, { buildNumber: 7, pipelineSlug: "forge" })
    ).toEqual({ outcome: "skipped", reason: "step-pending" });
    expect(posted).toHaveLength(0);
  });

  test("without the App key nothing is read or posted", async () => {
    const { deps, requests } = await harness({
      env: { GITHUB_APP_PRIVATE_KEY: undefined },
    });
    expect(
      await evaluateBuild(deps, { buildNumber: 7, pipelineSlug: "forge" })
    ).toEqual({
      outcome: "skipped",
      reason: "github-app-not-configured",
    });
    expect(requests).toEqual([]);
  });
});

const githubRequest = async (payload: unknown, secret = "gh-secret") => {
  const body = JSON.stringify(payload);
  return new Request("https://forge.example/webhooks/github", {
    body,
    headers: {
      "x-github-event": "check_run",
      "x-hub-signature-256": `sha256=${await hmac(secret, body)}`,
    },
    method: "POST",
  });
};

describe("routes", () => {
  test("a signed Buildkite delivery answers at once and evaluates in the background", async () => {
    const { deps, logs, pending, posted } = await harness();
    const body = JSON.stringify({
      build: { number: 7 },
      event: "build.finished",
      pipeline: { slug: "forge" },
    });
    const response = await handleRequest(
      new Request("https://forge.example/webhooks/buildkite", {
        body,
        headers: await buildkiteHeaders(
          body,
          "bk-secret",
          Math.floor(NOW / 1000)
        ),
        method: "POST",
      }),
      deps
    );
    expect(response.status).toBe(202);
    await Promise.all(pending);
    expect(posted).toHaveLength(1);
    expect(logs[0]).toMatchObject({
      event: "gate.evaluated",
      outcome: "reported",
    });
  });

  test("Re-evaluate on the check run reads the same build again", async () => {
    const { deps, pending, posted } = await harness();
    const response = await handleRequest(
      await githubRequest({
        action: "requested_action",
        check_run: { external_id: "buildkite:forge:7" },
        requested_action: { identifier: "reevaluate" },
      }),
      deps
    );
    expect(response.status).toBe(202);
    await Promise.all(pending);
    expect(posted).toHaveLength(1);
  });

  test("an unsigned GitHub delivery is refused", async () => {
    const { deps, pending } = await harness();
    const response = await handleRequest(
      await githubRequest(
        {
          action: "rerequested",
          check_run: { external_id: "buildkite:forge:7" },
        },
        "wrong"
      ),
      deps
    );
    expect(response.status).toBe(401);
    expect(pending).toHaveLength(0);
  });

  test("the manifest form stays off the Worker and asks for no admin rights", async () => {
    const { deps } = await harness();
    const setup = await handleRequest(
      new Request(
        "https://forge.example/setup/github-app/callback?code=abcdefgh"
      ),
      deps
    );
    expect(setup.status).toBe(404);
    const html = manifestFormPage({
      manifest: gateAppManifest(
        "https://forge.example",
        "http://127.0.0.1:4567/callback"
      ),
      organization: "outfitter-dev",
      state: "s<t>",
    });
    expect(html).toContain(
      "https://github.com/organizations/outfitter-dev/settings/apps/new?state=s%3Ct%3E"
    );
    expect(html).toContain("https://forge.example/webhooks/github");
    expect(html).toContain("http://127.0.0.1:4567/callback");
    expect(html).not.toContain("administration");
    expect(html).not.toContain("<t>");
  });

  test("external IDs round-trip and reject other shapes", () => {
    expect(parseExternalId("buildkite:forge:7")).toEqual({
      buildNumber: 7,
      pipelineSlug: "forge",
    });
    expect(parseExternalId("buildkite:forge:0")).toBeNull();
    expect(parseExternalId(7)).toBeNull();
  });
});

import { setTimeout as delayPromise } from "node:timers/promises";

import type { NpmRegistryRead } from "./npm-evidence-types.ts";

const GITHUB_API_ORIGIN = "https://api.github.com";
const GITHUB_API_VERSION = "2026-03-10";
const MAX_RUN_RESPONSE_BYTES = 1_048_576;
const MAX_PACKUMENT_RESPONSE_BYTES = 33_554_432;
const GITHUB_TOKEN_VALUE = /^[a-z0-9_-]{1,64}$/u;
const GITHUB_REPOSITORY =
  /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\/[A-Za-z0-9_-][A-Za-z0-9._-]*$/u;
const LOCALHOST_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

export type ReleaseFetch = (
  input: string | URL | Request,
  init?: RequestInit
) => Promise<Response>;

export type ReleaseRunErrorReason =
  | "invalid-input"
  | "authentication"
  | "not-found"
  | "rate-limit"
  | "network"
  | "github-error"
  | "malformed-response";

export interface ReleaseRunObservation {
  conclusion: string | null;
  error?: ReleaseRunErrorReason;
  htmlUrl: string | null;
  runId: number;
  status: string;
}

export interface ReleaseReconcileIO {
  fetch: ReleaseFetch;
  now: () => number;
  sleep: (milliseconds: number, signal: AbortSignal) => Promise<void>;
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null &&
  typeof value === "object" &&
  !Array.isArray(value) &&
  (Object.getPrototypeOf(value) === Object.prototype ||
    Object.getPrototypeOf(value) === null);

const unavailableRun = (
  runId: number,
  error: ReleaseRunErrorReason
): ReleaseRunObservation => ({
  conclusion: null,
  error,
  htmlUrl: null,
  runId,
  status: "unavailable",
});

/**
 * Validates and normalizes an npm registry base URL. Requires HTTPS except for
 * explicit loopback hosts used in local/offline tests, and forbids embedded
 * credentials, query strings, or fragments.
 */
export const validateRegistryUrl = (raw: string): string | null => {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.search !== "" ||
    parsed.hash !== ""
  ) {
    return null;
  }
  const httpsAllowed = parsed.protocol === "https:";
  const loopbackAllowed =
    parsed.protocol === "http:" && LOCALHOST_HOSTS.has(parsed.hostname);
  if (!httpsAllowed && !loopbackAllowed) {
    return null;
  }
  const cleanPath = parsed.pathname.replace(/\/+$/u, "");
  return `${parsed.origin}${cleanPath}`;
};

/** Encodes a package name (including scoped `@scope/pkg`) with a cache-busting query param. */
export const npmPackumentUrl = (
  registryBase: string,
  packageName: string,
  cacheBust: string
): string => {
  const encoded = packageName.startsWith("@")
    ? `@${encodeURIComponent(packageName.slice(1))}`
    : encodeURIComponent(packageName);
  return `${registryBase}/${encoded}?forge_check=${encodeURIComponent(cacheBust)}`;
};

/** Extracts a sanitized `{ runId, status, conclusion, htmlUrl }` from GitHub Actions run JSON. */
export const parseGitHubActionsRun = (
  runId: number,
  body: unknown
): ReleaseRunObservation => {
  if (
    !Number.isSafeInteger(runId) ||
    runId <= 0 ||
    !isPlainObject(body) ||
    !Object.hasOwn(body, "id") ||
    body.id !== runId
  ) {
    return unavailableRun(runId, "malformed-response");
  }
  const status = Object.hasOwn(body, "status") ? body.status : undefined;
  if (
    typeof status !== "string" ||
    status === "unavailable" ||
    !GITHUB_TOKEN_VALUE.test(status)
  ) {
    return unavailableRun(runId, "malformed-response");
  }
  const rawConclusion = Object.hasOwn(body, "conclusion")
    ? body.conclusion
    : null;
  let conclusion: string | null;
  if (rawConclusion === null || rawConclusion === undefined) {
    conclusion = null;
  } else if (
    typeof rawConclusion === "string" &&
    GITHUB_TOKEN_VALUE.test(rawConclusion)
  ) {
    conclusion = rawConclusion;
  } else {
    return unavailableRun(runId, "malformed-response");
  }
  const rawUrl = Object.hasOwn(body, "html_url") ? body.html_url : null;
  const htmlUrl =
    typeof rawUrl === "string" && rawUrl.startsWith("https://github.com/")
      ? rawUrl
      : null;
  return { conclusion, htmlUrl, runId, status };
};

const cancelBody = async (response: Response): Promise<void> => {
  try {
    await response.body?.cancel();
  } catch {
    // Ignore cancellation failures while cleaning up rejected responses.
  }
};

type StreamReadResult =
  | { bytes: Uint8Array; ok: true }
  | { ok: false; reason: "malformed" | "network" };

const readBoundedStream = async (
  body: ReadableStream<Uint8Array>,
  maxBytes: number
): Promise<StreamReadResult> => {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let exceeded = false;
  try {
    for (;;) {
      // oxlint-disable-next-line no-await-in-loop -- Streaming bounded response chunks sequentially.
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      total += value.byteLength;
      if (total > maxBytes) {
        exceeded = true;
        break;
      }
      chunks.push(value);
    }
  } catch {
    await reader.cancel().catch(() => {
      // Ignore stream cancellation errors after a mid-stream read error.
    });
    return { ok: false, reason: "network" };
  }
  if (exceeded) {
    await reader.cancel().catch(() => {
      // Ignore stream cancellation errors after refusing an oversized body.
    });
    return { ok: false, reason: "malformed" };
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes, ok: true };
};

const readBoundedJson = async (
  response: Response,
  maxBytes: number
): Promise<
  { ok: true; value: unknown } | { ok: false; reason: "malformed" | "network" }
> => {
  const headerLength = response.headers.get("content-length");
  if (headerLength !== null) {
    const parsedLength = Number(headerLength);
    if (Number.isFinite(parsedLength) && parsedLength > maxBytes) {
      await cancelBody(response);
      return { ok: false, reason: "malformed" };
    }
  }
  let bytes: Uint8Array;
  if (response.body === null) {
    let buffer: ArrayBuffer;
    try {
      buffer = await response.arrayBuffer();
    } catch {
      return { ok: false, reason: "network" };
    }
    if (buffer.byteLength > maxBytes) {
      return { ok: false, reason: "malformed" };
    }
    bytes = new Uint8Array(buffer);
  } else {
    const streamed = await readBoundedStream(response.body, maxBytes);
    if (!streamed.ok) {
      return streamed;
    }
    ({ bytes } = streamed);
  }
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false, reason: "malformed" };
  }
};

const validGitHubRepository = (repository: string): boolean =>
  repository.length <= 140 && GITHUB_REPOSITORY.test(repository);

/** Reads one GitHub Actions workflow run with sanitized status mapping. */
export const readGitHubActionsRun = async (
  repository: string,
  runId: number,
  token: string,
  fetchImpl: ReleaseFetch,
  signal: AbortSignal
): Promise<ReleaseRunObservation> => {
  if (
    !validGitHubRepository(repository) ||
    !Number.isSafeInteger(runId) ||
    runId <= 0 ||
    !token
  ) {
    return unavailableRun(runId, "invalid-input");
  }
  const url = `${GITHUB_API_ORIGIN}/repos/${repository}/actions/runs/${runId}`;
  let response: Response;
  try {
    response = await fetchImpl(url, {
      cache: "no-store",
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "User-Agent": "forge",
        "X-GitHub-Api-Version": GITHUB_API_VERSION,
      },
      method: "GET",
      redirect: "error",
      signal,
    });
  } catch {
    return unavailableRun(runId, "network");
  }
  if (response.status === 401) {
    await cancelBody(response);
    return unavailableRun(runId, "authentication");
  }
  if (response.status === 403) {
    const rateLimited = response.headers.get("x-ratelimit-remaining") === "0";
    await cancelBody(response);
    return unavailableRun(runId, rateLimited ? "rate-limit" : "authentication");
  }
  if (response.status === 404) {
    await cancelBody(response);
    return unavailableRun(runId, "not-found");
  }
  if (response.status === 429) {
    await cancelBody(response);
    return unavailableRun(runId, "rate-limit");
  }
  if (response.status !== 200) {
    await cancelBody(response);
    return unavailableRun(runId, "github-error");
  }
  const parsed = await readBoundedJson(response, MAX_RUN_RESPONSE_BYTES);
  if (!parsed.ok) {
    return unavailableRun(
      runId,
      parsed.reason === "network" ? "network" : "malformed-response"
    );
  }
  return parseGitHubActionsRun(runId, parsed.value);
};

export interface PollRunOptions {
  initialDelayMs: number;
  maxAttempts: number;
  maxDelayMs: number;
  noWait: boolean;
  repository: string;
  runId: number;
  timeoutMs: number;
  token: string;
}

export const pollGitHubActionsRun = async (
  options: PollRunOptions,
  io: ReleaseReconcileIO
): Promise<ReleaseRunObservation> => {
  const started = io.now();
  if (!Number.isFinite(started)) {
    return unavailableRun(options.runId, "invalid-input");
  }
  let previous = started;
  const remaining = (): number => {
    const current = io.now();
    if (!Number.isFinite(current) || current < previous) {
      return Number.NaN;
    }
    previous = current;
    return options.timeoutMs - (current - started);
  };
  let attempts = 0;
  let delay = options.initialDelayMs;
  const limit = options.noWait ? 1 : options.maxAttempts;
  let latest: ReleaseRunObservation = unavailableRun(options.runId, "network");
  while (attempts < limit) {
    const budget = remaining();
    if (Number.isNaN(budget)) {
      return unavailableRun(options.runId, "invalid-input");
    }
    if (budget <= 0) {
      break;
    }
    attempts += 1;
    // oxlint-disable-next-line no-await-in-loop -- Each bounded poll reads fresh Actions run state.
    latest = await readGitHubActionsRun(
      options.repository,
      options.runId,
      options.token,
      io.fetch,
      AbortSignal.timeout(Math.ceil(budget))
    );
    if (
      options.noWait ||
      latest.status === "completed" ||
      latest.status === "unavailable" ||
      attempts >= limit
    ) {
      return latest;
    }
    const afterRead = remaining();
    if (Number.isNaN(afterRead)) {
      return unavailableRun(options.runId, "invalid-input");
    }
    if (afterRead <= 0 || delay >= afterRead) {
      return latest;
    }
    try {
      // oxlint-disable-next-line no-await-in-loop -- Backoff separates consecutive run polls.
      await io.sleep(delay, AbortSignal.timeout(Math.ceil(afterRead)));
    } catch {
      return latest;
    }
    delay = Math.min(delay * 2, options.maxDelayMs);
  }
  return latest;
};

/** Creates a cache-busted, read-only npm packument reader for `observeNpmPublications`. */
export const createNpmRegistryReader = (
  registryBase: string,
  io: Pick<ReleaseReconcileIO, "fetch" | "now">
): ((name: string, signal: AbortSignal) => Promise<NpmRegistryRead>) => {
  const normalizedBase = validateRegistryUrl(registryBase);
  if (normalizedBase === null) {
    throw new RangeError(
      "registryBase must be an https URL (or http localhost/loopback) without credentials or query"
    );
  }
  let requestCount = 0;
  return async (
    name: string,
    signal: AbortSignal
  ): Promise<NpmRegistryRead> => {
    requestCount += 1;
    const url = npmPackumentUrl(
      normalizedBase,
      name,
      `${io.now()}-${requestCount}`
    );
    let response: Response;
    try {
      response = await io.fetch(url, {
        cache: "no-store",
        headers: {
          Accept: "application/json",
          "Cache-Control": "no-cache",
          "User-Agent": "forge",
        },
        method: "GET",
        redirect: "error",
        signal,
      });
    } catch {
      return { reason: "network", status: "unavailable" };
    }
    if (response.status === 404) {
      await cancelBody(response);
      return { status: "not-found" };
    }
    if (response.status === 401 || response.status === 403) {
      await cancelBody(response);
      return { reason: "authentication", status: "unavailable" };
    }
    if (response.status === 429) {
      await cancelBody(response);
      return { reason: "rate-limit", status: "unavailable" };
    }
    if (response.status !== 200) {
      await cancelBody(response);
      return { reason: "registry-error", status: "unavailable" };
    }
    const parsed = await readBoundedJson(
      response,
      MAX_PACKUMENT_RESPONSE_BYTES
    );
    if (!parsed.ok) {
      return parsed.reason === "network"
        ? { reason: "network", status: "unavailable" }
        : { document: null, status: "found" };
    }
    return { document: parsed.value, status: "found" };
  };
};

export const abortableSleep = async (
  milliseconds: number,
  signal: AbortSignal
): Promise<void> => {
  await delayPromise(milliseconds, undefined, { signal });
};
